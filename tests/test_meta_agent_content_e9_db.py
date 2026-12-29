"""Content Agent E9 on Postgres. Throwaway DB only: name contains test, port is not 5432/5433.

Application queries use a NOSUPERUSER NOBYPASSRLS role. Graph, clock, token decrypt and media URLs are fakes.
"""
from __future__ import annotations

import json
import os
import subprocess
import threading
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest import mock
from urllib.parse import urlparse

from ptt_meta.circuit_breakers import BreakerContext, evaluate_breakers
from ptt_meta.content_breaker import ContentBreaker
from ptt_meta.content_kill import ContentKill, K6_FLAG
from ptt_meta.content_post_requests import ContentPostRequests
from ptt_meta.content_publish import ContentPublish, PublishError
from ptt_meta.content_publish_queue import PublishQueue
from ptt_meta.content_safety_api import dispatch_safety
from ptt_meta.kill_switches import KillSwitchContext, evaluate_kill_switches
from tests.meta_agent_net_guard import block_outbound_network
from tests.test_meta_agent_content_e4_db import FakeDistortion, FakeLanding, FakeOcr
from tests.test_meta_agent_content_e8 import FakePublishGraph
from tests.test_meta_agent_content_e8_db import (
    CLIENT_A,
    CLIENT_A2,
    CLIENT_B,
    CLOCK,
    PAGE_TOKEN,
    PLAINTEXT,
    TENANT_A,
    TENANT_B,
    _decrypt,
    _media,
)
from tests.test_meta_agent_gd3_d3_db import _connect, _run
from ptt_meta.content_approval import ContentApproval
from ptt_meta.content_compliance import ContentCompliance

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2026-12-29-meta-agent-content-e9-safety-takedown.sql"
DOWN = ROOT / "docs" / "specs" / "2026-12-29-meta-agent-content-e9-safety-takedown.down.sql"
E8_UP = ROOT / "docs" / "specs" / "2026-12-28-meta-agent-content-e8-publish-queue.sql"
E7_UP = ROOT / "docs" / "specs" / "2026-12-27-meta-agent-content-e7-channels.sql"
E6_UP = ROOT / "docs" / "specs" / "2026-12-26-meta-agent-content-e6-approval.sql"
E5_UP = ROOT / "docs" / "specs" / "2026-12-25-meta-agent-content-e5-assets.sql"
E4_UP = ROOT / "docs" / "specs" / "2026-12-24-meta-agent-content-e4-compliance.sql"
E3_UP = ROOT / "docs" / "specs" / "2026-12-23-meta-agent-content-e3-generation.sql"
URL_ENV = "PTT_META_CONTENT_E9_TEST_DATABASE_URL"
APP = "content_e9_rls_app"
PSQL = os.environ.get("PSQL", "/opt/homebrew/opt/postgresql@17/bin/psql")
FLAGS = {
    "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_KILL_K6_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED": "0",
    "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED": "1",
    "PTT_META_AGENT_AUDIT_LOG_ENABLED": "1",
    "PTT_META_GRAPH_VERSION": "v21.0",
    "PTT_TOKEN_VAULT_KEY": "e9-test-vault-key-not-production",
    "PTT_META_AGENT_PREFLIGHT_ENABLED": "0",
    "PTT_META_AGENT_KILL_SWITCH_ENABLED": "0",
}
E8_FLAGS = dict(FLAGS)
E8_FLAGS["PTT_META_AGENT_CONTENT_KILL_K6_ENABLED"] = "0"
PAGE_PERMS = [
    "pages_manage_posts", "pages_read_engagement", "pages_manage_engagement",
    "pages_read_user_engagement", "pages_show_list",
]
IG_PERMS = ["instagram_basic", "instagram_content_publish"]
TABLES = (
    "content_kill_actions", "content_post_requests", "publish_jobs", "publish_attempts",
    "publish_targets", "meta_connections", "content_items", "content_variants", "content_calendar",
    "content_assets", "asset_provenance", "content_compliance_checks", "content_approvals",
    "content_approval_events", "content_crisis_events", "content_template_approvals",
    "content_auto_approvals", "client_delegations", "business_calendars", "business_holidays",
    "brand_kits", "kb_sources", "kb_claims", "clients", "tenants", "meta_policies",
    "notification_outbox", "tenant_role_assignments", "tenant_role_templates", "meta_client_context",
    "meta_client_preflight_config", "meta_preflight_dictionaries", "portal_client_users",
    "meta_agent_audit_log", "asset_reviews", "meta_kill_switches", "meta_circuit_breakers",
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


class FakeE9Graph(FakePublishGraph):
    def __init__(self) -> None:
        super().__init__()
        self.deleted: set[str] = set()
        self.raise_on_delete: BaseException | None = None
        self.delete_calls = 0
        self.get_fail_after_delete: tuple[int, dict[str, Any]] | None = None
        self.on_get: Any = None
        self.on_delete: Any = None

    def __call__(self, method: str, url: str, headers: dict[str, str], body: dict[str, Any] | None = None):
        parsed = urlparse(url)
        parts = parsed.path.strip("/").split("/", 1)
        clean = "/" + (parts[1] if len(parts) > 1 else parts[0])
        object_id = clean.lstrip("/")
        if method == "DELETE":
            self.calls.append({"method": method, "path": clean, "body": dict(body or {})})
            self.urls.append(url)
            self.headers.append(dict(headers))
            self.delete_calls += 1
            if self.on_delete is not None:
                self.on_delete(object_id)
            if self.raise_on_delete is not None:
                exc = self.raise_on_delete
                self.raise_on_delete = None
                raise exc
            self.created.pop(object_id, None)
            self.deleted.add(object_id)
            return 200, {"success": True}
        if method == "GET" and self.on_get is not None:
            self.on_get(object_id)
        if method == "GET" and self.get_fail_after_delete is not None and self.delete_calls:
            status, payload = self.get_fail_after_delete
            self.calls.append({"method": method, "path": clean, "body": {}})
            self.urls.append(url)
            self.headers.append(dict(headers))
            return status, payload
        if method == "GET" and object_id in self.deleted and object_id not in self.created:
            self.calls.append({"method": method, "path": clean, "body": {}})
            self.urls.append(url)
            self.headers.append(dict(headers))
            return 404, {"error": {"code": 100, "message": "gone"}}
        status, payload = super().__call__(method, url, headers, body)
        if method == "POST" and payload.get("id"):
            self.deleted.discard(str(payload.get("id")))
            self.deleted.discard(str(payload.get("post_id") or ""))
        if method == "GET" and object_id in self.created:
            stored = self.created[object_id]
            payload = dict(payload)
            payload["message"] = stored.get("message")
            payload["is_published"] = stored.get("is_published", False)
            payload["is_ai_generated"] = stored.get("is_ai_generated")
        if method == "POST" and object_id in self.created and body:
            self.created[object_id].update(dict(body))
        return status, payload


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


def setUpModule() -> None:
    url = _require_safe_url()
    admin = _connect(url)
    try:
        _run(admin, E3_UP)
        _run(admin, E4_UP)
        _run(admin, E5_UP)
        _run(admin, E6_UP)
        _run(admin, E7_UP)
        _run(admin, E8_UP)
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
            cur.execute(f"GRANT EXECUTE ON FUNCTION ptt_meta_k0_active() TO {APP}")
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

    def service(self, flags=None, transport=None, clock=None) -> ContentPublish:
        return ContentPublish(
            self.app_connect, clock=clock or (lambda: CLOCK), environ=flags or FLAGS,
            decrypt=_decrypt, media_url=_media, transport=transport,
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
                "content_kill_actions", "content_post_requests", "publish_attempts", "publish_jobs",
                "publish_targets", "meta_connections", "content_approval_events", "content_crisis_events",
                "content_template_approvals", "content_auto_approvals", "content_approvals",
                "content_compliance_checks", "asset_provenance", "content_assets", "content_variants",
                "content_items", "content_calendar", "tenant_role_assignments", "meta_client_context",
                "meta_client_preflight_config", "meta_preflight_dictionaries", "meta_policies",
                "notification_outbox", "meta_kill_switches", "meta_circuit_breakers",
            ):
                cur.execute(f"DELETE FROM {table} WHERE tenant_id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            cur.execute("SET session_replication_role = origin")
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
                ("approver-a", "approver", TENANT_A),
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
             check: bool = True) -> str:
        item_id = str(uuid.uuid4())
        calendar = str(uuid.uuid4())
        when = planned or (CLOCK + timedelta(hours=2))
        with self.admin.cursor() as cur:
            cur.execute(
                "INSERT INTO content_calendar (id, tenant_id, client_id, channel, planned_at, status) VALUES (%s, %s, %s, %s, %s, 'planned')",
                (calendar, tenant, client, channel, when),
            )
            cur.execute(
                """
                INSERT INTO content_items (
                    id, tenant_id, client_id, calendar_id, format, channel, caption, status,
                    created_by, is_template, claims_used, ai_disclosure_required
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, 'draft', 'creator-a', false, '[]'::jsonb, false)
                """,
                (item_id, tenant, client, calendar, fmt, channel, caption),
            )
        if check:
            ContentCompliance(
                self.app_connect, ocr=FakeOcr(caption), distortion=FakeDistortion(), landing=FakeLanding(),
            ).check_item(tenant, client, item_id)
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

    def target(self, *, client: str = CLIENT_A, tenant: str = TENANT_A, channel: str = "fb_page") -> str:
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
                    %s, 'connected', %s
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
                    CLOCK,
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

    def asset(self, item_id: str, *, mime: str = "image/jpeg", ratio: str = "1:1",
              client: str = CLIENT_A, tenant: str = TENANT_A) -> str:
        asset_id = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_assets (
                    id, tenant_id, content_item_id, aspect_ratio, mime, bytes, storage_ref, origin,
                    client_id, selected, content_sha256
                ) VALUES (%s, %s, %s, %s, %s, 1200, %s, 'real', %s, true, %s)
                """,
                (asset_id, tenant, item_id, ratio, mime, f"local/{asset_id}", client, f"e9-{asset_id}"),
            )
            cur.execute(
                "INSERT INTO asset_provenance (tenant_id, asset_id, params) VALUES (%s, %s, '{}'::jsonb)",
                (tenant, asset_id),
            )
        return asset_id

    def schedule(self, **kwargs: Any) -> tuple[dict[str, Any], FakeE9Graph, str]:
        fake = kwargs.pop("fake", None) or FakeE9Graph()
        if kwargs.get("fmt") == "reel":
            item_id = self.item(fmt="reel", check=False, planned=kwargs.get("planned"),
                                client=kwargs.get("client", CLIENT_A), tenant=kwargs.get("tenant", TENANT_A))
            self.asset(item_id, mime="video/mp4", ratio="9:16",
                       client=kwargs.get("client", CLIENT_A), tenant=kwargs.get("tenant", TENANT_A))
            ContentCompliance(
                self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
            ).check_item(kwargs.get("tenant", TENANT_A), kwargs.get("client", CLIENT_A), item_id)
            target_id = self.target(client=kwargs.get("client", CLIENT_A), tenant=kwargs.get("tenant", TENANT_A))
            self.approve(item_id, client=kwargs.get("client", CLIENT_A), tenant=kwargs.get("tenant", TENANT_A))
        else:
            item_id, target_id, _ = self.ready(**kwargs)
        job = self.enqueue(item_id, target_id, **kwargs)
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(kwargs.get("tenant", TENANT_A))
        stored = self.service().get_job(kwargs.get("tenant", TENANT_A), "admin-a", job["id"], client_id=kwargs.get("client", CLIENT_A))
        return stored, fake, target_id


class TestMigration(_Base):
    def test_up_twice_down_twice_up(self) -> None:
        self.assertEqual(self._psql("postgres", UP).returncode, 0)
        self.assertEqual(self._psql("postgres", UP, single=True).returncode, 0)
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop"})
        refused = self._psql("postgres", DOWN)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("refusing", (refused.stderr or "") + (refused.stdout or ""))
        with self.admin.cursor() as cur:
            cur.execute("SELECT relforcerowsecurity FROM pg_class WHERE relname = 'content_kill_actions'")
            self.assertTrue(cur.fetchone()[0])
            cur.execute("DELETE FROM meta_kill_switches WHERE level = 'K6'")
        self.assertEqual(self._psql("postgres", DOWN).returncode, 0)
        self.assertEqual(self._psql("postgres", DOWN, single=True).returncode, 0)
        self.assertEqual(self._psql("postgres", UP).returncode, 0)

    def test_rerun_e1_to_e8_after_e9(self) -> None:
        e1 = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-gd1-schema.sql"
        e2 = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-e2-planning.sql"
        for path in (e1, e2, E3_UP, E4_UP, E5_UP, E6_UP, E7_UP, E8_UP, UP):
            result = self._psql("postgres", path)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_rerun_e1_e2_rejects_unexpected_editor_cap(self) -> None:
        e1 = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-gd1-schema.sql"
        e2 = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-e2-planning.sql"
        with self.admin.cursor() as cur:
            cur.execute("SELECT caps FROM tenant_role_templates WHERE role_code = 'editor'")
            original = cur.fetchone()[0]
            cur.execute(
                """
                UPDATE tenant_role_templates
                   SET caps = caps || '["unexpected:admin_everything"]'::jsonb
                 WHERE role_code = 'editor'
                """
            )
        try:
            refused_e1 = self._psql("postgres", e1)
            refused_e2 = self._psql("postgres", e2)
            self.assertNotEqual(refused_e1.returncode, 0)
            self.assertNotEqual(refused_e2.returncode, 0)
            self.assertIn("editor", ((refused_e1.stderr or "") + (refused_e2.stderr or "")).lower())
        finally:
            with self.admin.cursor() as cur:
                cur.execute(
                    "UPDATE tenant_role_templates SET caps = %s::jsonb WHERE role_code = 'editor'",
                    (json.dumps(original) if not isinstance(original, str) else original,),
                )


class TestKillAndCancel(_Base):
    def test_k6_blocks_publish_and_cancels_scheduled_nearest_first(self) -> None:
        fake = FakeE9Graph()
        first, _, _ = self.schedule(planned=CLOCK + timedelta(hours=2), fake=fake)
        second, _, _ = self.schedule(planned=CLOCK + timedelta(hours=3), fake=fake)
        self.assertEqual(first["state"], "META_SCHEDULED")
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "su co"})
        fake.calls.clear()
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        deletes = [call["path"] for call in fake.calls if call["method"] == "DELETE"]
        self.assertEqual(deletes[0], f"/{first['meta_object_id']}")
        self.assertIn(f"/{second['meta_object_id']}", deletes)
        stored = self.service().get_job(TENANT_A, "admin-a", first["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "QUEUED")
        self.assertIsNone(stored["meta_object_id"])
        report = ContentKill(self.service()).report(TENANT_A, "admin-a")
        self.assertGreaterEqual(len(report["groups"]["cancelled_on_meta"]), 2)
        self.assertEqual(len(report["limits"]), 4)

    def test_k6_client_scope_leaves_other_client_publishing(self) -> None:
        job_a, fake, _ = self.schedule()
        item_b, target_b, _ = self.ready(client=CLIENT_A2)
        job_b = self.enqueue(item_b, target_b, client=CLIENT_A2)
        ContentKill(self.service()).activate(
            TENANT_A, "editor-a", {"scope": "client", "client_id": CLIENT_A, "reason": "khach a"},
            client_scope=[CLIENT_A],
        )
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        stored_a = self.service().get_job(TENANT_A, "admin-a", job_a["id"], client_id=CLIENT_A)
        stored_b = self.service().get_job(TENANT_A, "admin-a", job_b["id"], client_id=CLIENT_A2)
        self.assertEqual(stored_a["state"], "QUEUED")
        self.assertEqual(stored_b["state"], "META_SCHEDULED")

    def test_k1_blocks_publish_when_ads_kill_flag_off(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_kill_switches (id, tenant_id, level, scope_id, active, reason, actor, activated_at)
                VALUES (%s, %s, 'K1', NULL, true, 'k1', 'admin-a', %s)
                """,
                (str(uuid.uuid4()), TENANT_A, CLOCK),
            )
        fake = FakeE9Graph()
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "QUEUED")
        self.assertEqual(fake.calls, [])
        decision = evaluate_kill_switches(
            KillSwitchContext(tenant_id=TENANT_A, client_id=CLIENT_A),
            environ={"PTT_META_AGENT_KILL_SWITCH_ENABLED": "0"},
        )
        self.assertFalse(decision.blocked)

    def test_k3_does_not_block_publish(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_kill_switches (id, tenant_id, level, scope_id, active, reason, actor, activated_at)
                VALUES (%s, %s, 'K3', 'act_1', true, 'k3', 'admin-a', %s)
                """,
                (str(uuid.uuid4()), TENANT_A, CLOCK),
            )
        fake = FakeE9Graph()
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "META_SCHEDULED")

    def test_reels_scheduled_are_cancel_unsupported(self) -> None:
        stored, fake, _ = self.schedule(fmt="reel")
        self.assertEqual(stored["state"], "META_SCHEDULED")
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop"})
        fake.calls.clear()
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        self.assertFalse(any(call["method"] == "DELETE" for call in fake.calls))
        report = ContentKill(self.service()).report(TENANT_A, "admin-a")
        self.assertTrue(report["groups"]["cancel_failed"])

    def test_published_during_kill_is_not_deleted(self) -> None:
        stored, fake, _ = self.schedule()
        fake.created[stored["meta_object_id"]]["is_published"] = True
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop"})
        fake.calls.clear()
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        self.assertFalse(any(call["method"] == "DELETE" for call in fake.calls))
        report = ContentKill(self.service()).report(TENANT_A, "admin-a")
        self.assertTrue(report["groups"]["published_during_kill"])

    def test_unknown_delete_reads_back_and_does_not_delete_twice(self) -> None:
        stored, fake, _ = self.schedule()
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop"})
        fake.raise_on_delete = ConnectionResetError("reset")
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        self.assertEqual(fake.delete_calls, 1)
        after = self.service().get_job(TENANT_A, "admin-a", stored["id"], client_id=CLIENT_A)
        self.assertEqual(after["state"], "META_SCHEDULED")

    def test_deactivate_republishes_kill_cancel_not_user_cancel(self) -> None:
        stored, fake, _ = self.schedule()
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop"})
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        ContentKill(self.service()).deactivate(TENANT_A, "approver-a", {"scope": "tenant", "reason": "xong"})
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        again = self.service().get_job(TENANT_A, "admin-a", stored["id"], client_id=CLIENT_A)
        self.assertEqual(again["state"], "META_SCHEDULED")

        other, fake2, _ = self.schedule()
        cancelled = self.service(transport=fake2).cancel(TENANT_A, "admin-a", other["id"], reason="user")
        self.assertEqual(cancelled["state"], "CANCELLED")
        with block_outbound_network():
            PublishQueue(self.service(transport=fake2), transport=fake2).process_tenant(TENANT_A)
        still = self.service().get_job(TENANT_A, "admin-a", other["id"], client_id=CLIENT_A)
        self.assertEqual(still["state"], "CANCELLED")

    def test_editor_can_activate_but_not_deactivate(self) -> None:
        ContentKill(self.service()).activate(
            TENANT_A, "editor-a", {"scope": "client", "client_id": CLIENT_A, "reason": "editor"},
            client_scope=[CLIENT_A],
        )
        with self.assertRaises(PublishError) as caught:
            ContentKill(self.service()).deactivate(
                TENANT_A, "editor-a", {"scope": "client", "client_id": CLIENT_A, "reason": "no"},
                client_scope=[CLIENT_A],
            )
        self.assertEqual(caught.exception.status, 403)
        with self.assertRaises(PublishError) as missing:
            ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": ""})
        self.assertEqual(missing.exception.status, 400)
        with self.assertRaises(PublishError) as scope:
            ContentKill(self.service()).activate(
                TENANT_A, "editor-a", {"scope": "client", "client_id": CLIENT_A2, "reason": "x"},
                client_scope=[CLIENT_A],
            )
        self.assertEqual(scope.exception.status, 404)

    def test_e9_cancel_and_reschedule_meta_scheduled(self) -> None:
        stored, fake, _ = self.schedule()
        cancelled = self.service(transport=fake).cancel(TENANT_A, "admin-a", stored["id"], reason="user")
        self.assertEqual(cancelled["state"], "CANCELLED")
        other, fake2, _ = self.schedule()
        moved = self.service(transport=fake2).reschedule(
            TENANT_A, "admin-a", other["id"], (CLOCK + timedelta(hours=5)).isoformat(),
        )
        self.assertEqual(moved["state"], "QUEUED")
        self.assertFalse(moved["late_override"])
        e8 = self.service(flags=E8_FLAGS, transport=fake2)
        third, fake3, _ = self.schedule()
        with self.assertRaises(PublishError) as caught:
            e8.cancel(TENANT_A, "admin-a", third["id"])
        self.assertEqual(caught.exception.code, "already_on_meta_cancel_in_e9")

    def test_reschedule_checks_before_meta_delete(self) -> None:
        stored, fake, _ = self.schedule()
        object_id = stored["meta_object_id"]
        fake.calls.clear()
        with self.assertRaises(PublishError) as too_far:
            self.service(transport=fake).reschedule(
                TENANT_A, "admin-a", stored["id"], (CLOCK + timedelta(days=400)).isoformat(),
            )
        self.assertEqual(too_far.exception.status, 400)
        self.assertEqual(too_far.exception.code, "planned_at_too_far")
        self.assertFalse(any(call["method"] == "DELETE" for call in fake.calls))
        still = self.service().get_job(TENANT_A, "admin-a", stored["id"], client_id=CLIENT_A)
        self.assertEqual(still["state"], "META_SCHEDULED")
        self.assertEqual(still["meta_object_id"], object_id)

        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_items SET caption = %s WHERE id = %s",
                ("Caption da doi.", stored["content_item_id"]),
            )
        fake.calls.clear()
        with self.assertRaises(PublishError) as mismatch:
            self.service(transport=fake).reschedule(
                TENANT_A, "admin-a", stored["id"], (CLOCK + timedelta(hours=5)).isoformat(),
            )
        self.assertEqual(mismatch.exception.status, 409)
        self.assertEqual(mismatch.exception.code, "fingerprint_mismatch")
        self.assertFalse(any(call["method"] == "DELETE" for call in fake.calls))
        again = self.service().get_job(TENANT_A, "admin-a", stored["id"], client_id=CLIENT_A)
        self.assertEqual(again["state"], "META_SCHEDULED")
        self.assertEqual(again["meta_object_id"], object_id)

    def test_k6_cancel_lease_blocks_user_cancel_and_keeps_cancelled(self) -> None:
        stored, fake, _ = self.schedule()
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop"})
        seen: dict[str, Any] = {}

        def during_get(_object_id: str) -> None:
            if seen:
                return
            with self.admin.cursor() as cur:
                cur.execute(
                    "SELECT lease_owner, lease_expires_at, state FROM publish_jobs WHERE id = %s",
                    (stored["id"],),
                )
                owner, expires, state = cur.fetchone()
            seen["owner"] = owner
            seen["expires"] = expires
            seen["state"] = state

        fake.on_get = during_get
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        self.assertTrue(seen.get("owner"))
        self.assertGreater(seen["expires"], CLOCK)
        self.assertEqual(seen["expires"], CLOCK + timedelta(seconds=300))
        self.assertEqual(seen["state"], "META_SCHEDULED")

        leased, fake_leased, _ = self.schedule()
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE publish_jobs
                   SET lease_owner = 'e9-worker', lease_expires_at = %s
                 WHERE id = %s
                """,
                (CLOCK + timedelta(seconds=300), leased["id"]),
            )
        with self.assertRaises(PublishError) as caught:
            self.service(transport=fake_leased).cancel(TENANT_A, "admin-a", leased["id"], reason="user")
        self.assertEqual(caught.exception.code, "job_in_flight")

        other, fake2, _ = self.schedule()
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop2"})
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE publish_jobs
                   SET state = 'CANCELLED', lease_owner = 'e9-worker', lease_expires_at = %s
                 WHERE id = %s
                """,
                (CLOCK + timedelta(seconds=300), other["id"]),
            )
        queue = PublishQueue(self.service(transport=fake2), transport=fake2)
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                self.service()._scope(cur, TENANT_A, CLIENT_A)
                job = self.service()._load_job(cur, TENANT_A, other["id"])
                job["lease_owner"] = "e9-worker"
                queue.cancel_scheduled_on_meta(
                    conn, cur, job, reason="kill", actor="e9-worker", user_cancel=False,
                )
            conn.commit()
        finally:
            conn.close()
        kept = self.service().get_job(TENANT_A, "admin-a", other["id"], client_id=CLIENT_A)
        self.assertEqual(kept["state"], "CANCELLED")

    def test_unknown_delete_rate_limit_readback_is_not_gone(self) -> None:
        stored, fake, _ = self.schedule()
        object_id = stored["meta_object_id"]
        fake.raise_on_delete = ConnectionResetError("reset")
        fake.get_fail_after_delete = (400, {"error": {"message": "Application request limit reached", "code": 4}})
        with self.assertRaises(PublishError) as caught:
            self.service(transport=fake).cancel(TENANT_A, "admin-a", stored["id"], reason="user")
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(caught.exception.code, "cancel_unknown")
        still = self.service().get_job(TENANT_A, "admin-a", stored["id"], client_id=CLIENT_A)
        self.assertEqual(still["state"], "META_SCHEDULED")
        self.assertEqual(still["meta_object_id"], object_id)

        other, fake2, _ = self.schedule()
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop"})
        fake2.raise_on_delete = ConnectionResetError("reset")
        fake2.get_fail_after_delete = (400, {"error": {"message": "Application request limit reached", "code": 4}})
        with block_outbound_network():
            PublishQueue(self.service(transport=fake2), transport=fake2).process_tenant(TENANT_A)
        held = self.service().get_job(TENANT_A, "admin-a", other["id"], client_id=CLIENT_A)
        self.assertEqual(held["state"], "META_SCHEDULED")
        self.assertEqual(held["meta_object_id"], other["meta_object_id"])

    def test_k6_target_scope_hides_other_client(self) -> None:
        target_id = self.target(client=CLIENT_A2)
        ContentKill(self.service()).activate(
            TENANT_A, "admin-a", {"scope": "target", "target_id": target_id, "reason": "kenh"},
        )
        with self.assertRaises(PublishError) as caught:
            ContentKill(self.service()).deactivate(
                TENANT_A, "approver-a",
                {"scope": "target", "target_id": target_id, "reason": "tat"},
                client_scope=[CLIENT_A],
            )
        self.assertEqual(caught.exception.status, 404)
        listed = ContentKill(self.service()).list_switches(
            TENANT_A, "editor-a", client_scope=[CLIENT_A],
        )["switches"]
        self.assertFalse(any(row.get("scope_id") == f"target:{target_id}" for row in listed))
        report = ContentKill(self.service()).report(TENANT_A, "editor-a", client_scope=[CLIENT_A])
        dumped = json.dumps(report)
        self.assertNotIn(target_id, dumped)

    def test_flag_off_and_scope_and_kind(self) -> None:
        def boom():
            raise AssertionError("database opened")

        status, body = dispatch_safety(_Deps(boom, environ={}), _Who(), "GET", "/content-safety/me", {}, b"")
        self.assertEqual(status, 404)
        status, body = dispatch_safety(
            _Deps(self.app_connect), _Who(kind="client"), "GET", "/content-safety/me", {}, b"",
        )
        self.assertEqual(status, 404)
        status, body = dispatch_safety(
            _Deps(self.app_connect), _Who(client_scope=None), "GET", "/content-safety/kill-switches", {}, b"",
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["switches"], [])


class TestBreakerAndR3(_Base):
    def test_cb12_opens_on_auth_and_blocks_only_that_target(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        fake = FakeE9Graph()
        fake.fail_always = (401, {"error": {"code": 190}})
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        rows = ContentBreaker(self.service()).list_breakers(TENANT_A, "admin-a")["breakers"]
        self.assertTrue(any(row["target_id"] == target_id and row["state"] == "open" for row in rows))
        item2, target2, _ = self.ready()
        job2 = self.enqueue(item2, target2)
        fake2 = FakeE9Graph()
        with block_outbound_network():
            PublishQueue(self.service(transport=fake2), transport=fake2).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        other = self.service().get_job(TENANT_A, "admin-a", job2["id"], client_id=CLIENT_A)
        self.assertNotEqual(stored["state"], "META_SCHEDULED")
        self.assertEqual(other["state"], "META_SCHEDULED")
        ContentBreaker(self.service()).reset(TENANT_A, "admin-a", {"target_id": target_id, "reason": "ok"})
        ads = evaluate_breakers(BreakerContext(tenant_id=TENANT_A), environ={"PTT_META_AGENT_BREAKERS_ENABLED": "0"})
        self.assertFalse(ads.blocked)

    def test_r3_flow_and_self_approve_refused(self) -> None:
        stored, fake, _ = self.schedule()
        fake.created[stored["meta_object_id"]]["is_published"] = True
        later = CLOCK + timedelta(hours=2, seconds=12)
        service = self.service(transport=fake, clock=lambda: later)
        with block_outbound_network():
            PublishQueue(service, transport=fake).process_tenant(TENANT_A)
        published = service.get_job(TENANT_A, "admin-a", stored["id"], client_id=CLIENT_A)
        self.assertEqual(published["state"], "PUBLISHED")
        posts = ContentPostRequests(service, transport=fake)
        created = posts.create(TENANT_A, "editor-a", {
            "job_id": stored["id"], "action": "post_delete", "reason": "go bai",
        })
        self.assertEqual(created["status"], "PENDING_APPROVAL")
        with self.assertRaises(PublishError) as self_ok:
            posts.decide(TENANT_A, "editor-a", created["id"], approve=True)
        self.assertIn(self_ok.exception.status, {403, 409})
        with self.assertRaises(PublishError) as pending:
            posts.execute(TENANT_A, "approver-a", created["id"])
        self.assertEqual(pending.exception.status, 409)
        approved = posts.decide(TENANT_A, "approver-a", created["id"], approve=True)
        self.assertEqual(approved["status"], "APPROVED")
        fake.calls.clear()
        done = posts.execute(TENANT_A, "approver-a", created["id"])
        self.assertEqual(done["status"], "DONE")
        self.assertEqual(sum(1 for call in fake.calls if call["method"] == "DELETE"), 1)

    def test_scheduled_lookup_ignores_old_created_time(self) -> None:
        stored, fake, target_id = self.schedule()
        object_id = stored["meta_object_id"]
        caption = "Bài giới thiệu."
        planned = CLOCK + timedelta(hours=2)
        fake.created["oldpost"] = {
            "message": caption,
            "scheduled_publish_time": int(planned.timestamp()),
            "created_time": "2026-12-01T00:00:00+00:00",
            "is_published": False,
        }
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE publish_jobs SET meta_object_id = NULL, state = 'QUEUED' WHERE id = %s",
                (stored["id"],),
            )
            cur.execute(
                """
                INSERT INTO publish_attempts (
                    tenant_id, client_id, job_id, attempt_no, step, request_method, request_path,
                    outcome, started_at, finished_at
                ) VALUES (%s, %s, %s, 9, 'fb_create_scheduled', 'POST', '/feed', 'unknown', %s, %s)
                """,
                (TENANT_A, CLIENT_A, stored["id"], CLOCK, CLOCK),
            )
        fake.created.pop(object_id, None)
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        after = self.service().get_job(TENANT_A, "admin-a", stored["id"], client_id=CLIENT_A)
        self.assertNotEqual(after["state"], "PUBLISHED")
        self.assertNotEqual(after.get("meta_object_id"), "oldpost")

    def test_rls_hides_other_tenant(self) -> None:
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "a"})
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_B,))
                cur.execute("SELECT count(*) FROM content_kill_actions")
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute("SELECT count(*) FROM meta_kill_switches WHERE level = 'K6'")
                self.assertEqual(cur.fetchone()[0], 0)
            conn.commit()
        finally:
            conn.close()
        dumped = json.dumps(ContentKill(self.service()).list_switches(TENANT_A, "admin-a"))
        self.assertNotIn(PLAINTEXT, dumped)
        self.assertNotIn(PAGE_TOKEN, dumped)
        self.assertNotIn("token", dumped.lower())

    def test_k0_env_and_k0_db_and_k2_block_publish(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        fake = FakeE9Graph()
        k0_flags = dict(FLAGS)
        k0_flags["PTT_META_AGENT_KILL_K0"] = "1"
        with block_outbound_network():
            PublishQueue(self.service(flags=k0_flags, transport=fake), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "QUEUED")
        self.assertEqual(fake.calls, [])

        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_kill_switches (tenant_id, level, active, reason, actor, activated_at)
                VALUES (%s, 'K0', true, 'k0', 'platform', %s)
                """,
                (TENANT_A, CLOCK),
            )
        fake.calls.clear()
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        self.assertEqual(fake.calls, [])
        with self.admin.cursor() as cur:
            cur.execute("UPDATE meta_kill_switches SET active = false WHERE level = 'K0'")
            cur.execute(
                """
                INSERT INTO meta_kill_switches (id, tenant_id, level, scope_id, active, reason, actor, activated_at)
                VALUES (%s, %s, 'K2', %s, true, 'k2', 'admin-a', %s)
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A, CLOCK),
            )
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "QUEUED")
        self.assertEqual(fake.calls, [])

    def test_k0_blocks_kill_cancel(self) -> None:
        stored, fake, _ = self.schedule()
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop"})
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_kill_switches (tenant_id, level, active, reason, actor, activated_at)
                VALUES (%s, 'K0', true, 'k0', 'platform', %s)
                """,
                (TENANT_A, CLOCK),
            )
        fake.calls.clear()
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        self.assertFalse(any(call["method"] == "DELETE" for call in fake.calls))
        after = self.service().get_job(TENANT_A, "admin-a", stored["id"], client_id=CLIENT_A)
        self.assertEqual(after["state"], "META_SCHEDULED")

    def test_lease_blocks_meta_cancel(self) -> None:
        stored, fake, _ = self.schedule()
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE publish_jobs SET lease_owner = 'other', lease_expires_at = %s WHERE id = %s",
                (CLOCK + timedelta(minutes=5), stored["id"]),
            )
        with self.assertRaises(PublishError) as caught:
            self.service(transport=fake).cancel(TENANT_A, "admin-a", stored["id"], reason="user")
        self.assertEqual(caught.exception.code, "job_in_flight")

    def test_reels_user_cancel_is_unsupported(self) -> None:
        stored, fake, _ = self.schedule(fmt="reel")
        with self.assertRaises(PublishError) as caught:
            self.service(transport=fake).cancel(TENANT_A, "admin-a", stored["id"], reason="user")
        self.assertEqual(caught.exception.code, "reels_cancel_unsupported")
        self.assertFalse(any(call["method"] == "DELETE" for call in fake.calls))

    def test_cb12_consecutive_success_reset_and_reconnect(self) -> None:
        _item, target_id, _ = self.ready()
        fake = FakeE9Graph()
        fake.fail_always = (500, {"error": {"code": 1}})
        jobs = []
        posts_after_failures = 0
        for _ in range(3):
            item_id = self.item()
            self.approve(item_id)
            job = self.enqueue(item_id, target_id)
            jobs.append(job)
            with self.admin.cursor() as cur:
                cur.execute(
                    "UPDATE publish_jobs SET next_attempt_at = %s, state = 'QUEUED', hold_reason = NULL WHERE id = %s",
                    (CLOCK, job["id"]),
                )
            with block_outbound_network():
                PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
            posts_after_failures = len([
                call for call in fake.calls if call["method"] == "POST" and call["path"].endswith("/feed")
            ])
        self.assertEqual(posts_after_failures, 3)
        job = jobs[-1]
        rows = ContentBreaker(self.service()).list_breakers(TENANT_A, "admin-a")["breakers"]
        opened = [row for row in rows if row["target_id"] == target_id]
        self.assertTrue(opened and opened[0]["state"] == "open")
        held = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(held["state"], "ON_HOLD")
        self.assertEqual(held["hold_reason"], "unknown_write_needs_review")
        fake.fail_always = None
        calls_before_open = len(fake.calls)
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        self.assertEqual(len(fake.calls), calls_before_open)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE publish_targets SET status = 'connected', last_checked_at = %s WHERE id = %s",
                (CLOCK + timedelta(minutes=1), target_id),
            )
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                self.service()._scope(cur, TENANT_A, CLIENT_A)
                from ptt_meta.content_breaker import evaluate_cb12
                evaluate_cb12(cur, TENANT_A, target_id, FLAGS)
            conn.commit()
        finally:
            conn.close()
        rows = ContentBreaker(self.service()).list_breakers(TENANT_A, "admin-a")["breakers"]
        closed = [row for row in rows if row["target_id"] == target_id][0]
        self.assertEqual(closed["state"], "closed")
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        stored = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertEqual(stored["state"], "ON_HOLD")
        self.assertEqual(stored["hold_reason"], "unknown_write_needs_review")
        posts_final = len([
            call for call in fake.calls if call["method"] == "POST" and call["path"].endswith("/feed")
        ])
        self.assertEqual(posts_final, posts_after_failures)

    def test_cb12_reconnect_resets_consecutive_failures(self) -> None:
        item_id, target_id, _ = self.ready()
        job = self.enqueue(item_id, target_id)
        fake = FakeE9Graph()
        fake.fail_always = (500, {"error": {"code": 1}})
        for _ in range(3):
            with self.admin.cursor() as cur:
                cur.execute(
                    "UPDATE publish_jobs SET next_attempt_at = %s, state = 'QUEUED', hold_reason = NULL WHERE id = %s",
                    (CLOCK, job["id"]),
                )
            with block_outbound_network():
                PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE publish_targets SET status = 'connected', last_checked_at = %s WHERE id = %s",
                (CLOCK + timedelta(minutes=1), target_id),
            )
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                self.service()._scope(cur, TENANT_A, CLIENT_A)
                from ptt_meta.content_breaker import evaluate_cb12
                evaluate_cb12(cur, TENANT_A, target_id, FLAGS)
            conn.commit()
        finally:
            conn.close()
        rows = ContentBreaker(self.service()).list_breakers(TENANT_A, "admin-a")["breakers"]
        closed = [row for row in rows if row["target_id"] == target_id][0]
        self.assertEqual(closed["state"], "closed")
        self.assertEqual(int((closed.get("meta") or {}).get("consecutive_failures") or 0), 0)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE publish_jobs SET next_attempt_at = %s, state = 'QUEUED', hold_reason = NULL WHERE id = %s",
                (CLOCK, job["id"]),
            )
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        rows = ContentBreaker(self.service()).list_breakers(TENANT_A, "admin-a")["breakers"]
        after = [row for row in rows if row["target_id"] == target_id][0]
        self.assertEqual(after["state"], "closed")
        self.assertEqual(int((after.get("meta") or {}).get("consecutive_failures") or 0), 1)

    def test_r3_execute_k0_keeps_approved(self) -> None:
        stored, fake, _ = self.schedule()
        fake.created[stored["meta_object_id"]]["is_published"] = True
        later = CLOCK + timedelta(hours=2, seconds=12)
        service = self.service(transport=fake, clock=lambda: later)
        with block_outbound_network():
            PublishQueue(service, transport=fake).process_tenant(TENANT_A)
        posts = ContentPostRequests(service, transport=fake)
        created = posts.create(TENANT_A, "editor-a", {
            "job_id": stored["id"], "action": "post_delete", "reason": "go bai",
        })
        posts.decide(TENANT_A, "approver-a", created["id"], approve=True)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_kill_switches (tenant_id, level, active, reason, actor, activated_at)
                VALUES (%s, 'K0', true, 'k0', 'platform', %s)
                """,
                (TENANT_A, CLOCK),
            )
        fake.calls.clear()
        with self.assertRaises(PublishError) as caught:
            posts.execute(TENANT_A, "approver-a", created["id"])
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(caught.exception.code, "kill_switch_active:K0")
        kept = posts.list_requests(TENANT_A, "approver-a")
        row = [item for item in kept["requests"] if item["id"] == created["id"]][0]
        self.assertEqual(row["status"], "APPROVED")
        self.assertFalse(any(call["method"] == "DELETE" for call in fake.calls))
        with self.admin.cursor() as cur:
            cur.execute("UPDATE meta_kill_switches SET active = false WHERE level = 'K0'")
        done = posts.execute(TENANT_A, "approver-a", created["id"])
        self.assertEqual(done["status"], "DONE")

    def _hold_delete(self, fake: FakeE9Graph) -> tuple[threading.Event, threading.Event]:
        entered = threading.Event()
        release = threading.Event()

        def on_delete(_object_id: str) -> None:
            entered.set()
            if not release.wait(8):
                raise TimeoutError("delete hold timed out")

        fake.on_delete = on_delete
        return entered, release

    def _lease_row(self, job_id: str) -> tuple[Any, Any, str]:
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT lease_owner, lease_expires_at, state FROM publish_jobs WHERE id = %s",
                (job_id,),
            )
            owner, expires, state = cur.fetchone()
        return owner, expires, state

    def test_user_cancel_lease_blocks_concurrent_k6(self) -> None:
        stored, fake, _ = self.schedule()
        object_id = stored["meta_object_id"]
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop"})
        entered, release = self._hold_delete(fake)
        outcome: dict[str, Any] = {}

        def run_cancel() -> None:
            try:
                outcome["job"] = self.service(transport=fake).cancel(
                    TENANT_A, "admin-a", stored["id"], reason="user",
                )
            except Exception as exc:  # noqa: BLE001
                outcome["error"] = exc

        worker = threading.Thread(target=run_cancel)
        worker.start()
        self.assertTrue(entered.wait(8))
        owner, expires, state = self._lease_row(stored["id"])
        self.assertTrue(owner)
        self.assertGreater(expires, CLOCK)
        self.assertEqual(expires, CLOCK + timedelta(seconds=300))
        self.assertEqual(state, "META_SCHEDULED")
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        self.assertEqual(fake.delete_calls, 1)
        release.set()
        worker.join(8)
        self.assertFalse(worker.is_alive())
        self.assertNotIn("error", outcome)
        self.assertEqual(outcome["job"]["state"], "CANCELLED")
        kept = self.service().get_job(TENANT_A, "admin-a", stored["id"], client_id=CLIENT_A)
        self.assertEqual(kept["state"], "CANCELLED")
        self.assertIsNone(kept.get("meta_object_id"))

        ContentKill(self.service()).deactivate(TENANT_A, "approver-a", {"scope": "tenant", "reason": "xong"})
        other, fake2, _ = self.schedule()
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop2"})
        fake2.raise_on_delete = ConnectionResetError("reset")
        entered2, release2 = self._hold_delete(fake2)
        unknown: dict[str, Any] = {}

        def run_unknown() -> None:
            try:
                self.service(transport=fake2).cancel(TENANT_A, "admin-a", other["id"], reason="user")
            except Exception as exc:  # noqa: BLE001
                unknown["error"] = exc

        worker2 = threading.Thread(target=run_unknown)
        worker2.start()
        self.assertTrue(entered2.wait(8))
        owner2, expires2, state2 = self._lease_row(other["id"])
        self.assertTrue(owner2)
        self.assertEqual(expires2, CLOCK + timedelta(seconds=300))
        self.assertEqual(state2, "META_SCHEDULED")
        with block_outbound_network():
            PublishQueue(self.service(transport=fake2), transport=fake2).process_tenant(TENANT_A)
        self.assertEqual(fake2.delete_calls, 1)
        release2.set()
        worker2.join(8)
        self.assertFalse(worker2.is_alive())
        self.assertIsInstance(unknown.get("error"), PublishError)
        self.assertEqual(unknown["error"].status, 409)
        self.assertEqual(unknown["error"].code, "cancel_unknown")
        held = self.service().get_job(TENANT_A, "admin-a", other["id"], client_id=CLIENT_A)
        self.assertEqual(held["state"], "META_SCHEDULED")
        self.assertEqual(held["meta_object_id"], other["meta_object_id"])
        owner_after, expires_after, _ = self._lease_row(other["id"])
        self.assertIsNone(owner_after)
        self.assertIsNone(expires_after)

    def test_reschedule_lease_blocks_concurrent_k6(self) -> None:
        stored, fake, _ = self.schedule()
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop"})
        entered, release = self._hold_delete(fake)
        outcome: dict[str, Any] = {}

        def run_reschedule() -> None:
            try:
                outcome["job"] = self.service(transport=fake).reschedule(
                    TENANT_A, "admin-a", stored["id"], (CLOCK + timedelta(hours=5)).isoformat(),
                )
            except Exception as exc:  # noqa: BLE001
                outcome["error"] = exc

        worker = threading.Thread(target=run_reschedule)
        worker.start()
        self.assertTrue(entered.wait(8))
        owner, expires, state = self._lease_row(stored["id"])
        self.assertTrue(owner)
        self.assertEqual(expires, CLOCK + timedelta(seconds=300))
        self.assertEqual(state, "META_SCHEDULED")
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        self.assertEqual(fake.delete_calls, 1)
        release.set()
        worker.join(8)
        self.assertFalse(worker.is_alive())
        self.assertNotIn("error", outcome)
        self.assertEqual(outcome["job"]["state"], "QUEUED")
        kept = self.service().get_job(TENANT_A, "admin-a", stored["id"], client_id=CLIENT_A)
        self.assertEqual(kept["state"], "QUEUED")
        self.assertIsNone(kept.get("meta_object_id"))

    def test_permission_readback_is_not_gone(self) -> None:
        stored, fake, _ = self.schedule()
        object_id = stored["meta_object_id"]
        fake.raise_on_delete = ConnectionResetError("reset")
        fake.get_fail_after_delete = (
            403, {"error": {"code": 200, "message": "Permissions error: does not exist or missing"}},
        )
        with self.assertRaises(PublishError) as caught:
            self.service(transport=fake).cancel(TENANT_A, "admin-a", stored["id"], reason="user")
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(caught.exception.code, "cancel_unknown")
        still = self.service().get_job(TENANT_A, "admin-a", stored["id"], client_id=CLIENT_A)
        self.assertEqual(still["state"], "META_SCHEDULED")
        self.assertEqual(still["meta_object_id"], object_id)

        published, fake_r3, _ = self.schedule()
        fake_r3.created[published["meta_object_id"]]["is_published"] = True
        later = CLOCK + timedelta(hours=2, seconds=12)
        service = self.service(transport=fake_r3, clock=lambda: later)
        with block_outbound_network():
            PublishQueue(service, transport=fake_r3).process_tenant(TENANT_A)
        posts = ContentPostRequests(service, transport=fake_r3)
        created = posts.create(TENANT_A, "editor-a", {
            "job_id": published["id"], "action": "post_delete", "reason": "go bai",
        })
        posts.decide(TENANT_A, "approver-a", created["id"], approve=True)
        fake_r3.raise_on_delete = ConnectionResetError("reset")
        fake_r3.get_fail_after_delete = (
            403, {"error": {"code": 200, "message": "Permissions error: does not exist or missing"}},
        )
        done = posts.execute(TENANT_A, "approver-a", created["id"])
        self.assertEqual(done["status"], "FAILED")
        self.assertEqual(done["result_code"], "delete_unknown")

    def test_empty_readback_is_not_gone(self) -> None:
        stored, fake, _ = self.schedule()
        object_id = stored["meta_object_id"]
        fake.raise_on_delete = ConnectionResetError("reset")
        fake.get_fail_after_delete = (200, {})
        with self.assertRaises(PublishError) as caught:
            self.service(transport=fake).cancel(TENANT_A, "admin-a", stored["id"], reason="user")
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual(caught.exception.code, "cancel_unknown")
        still = self.service().get_job(TENANT_A, "admin-a", stored["id"], client_id=CLIENT_A)
        self.assertEqual(still["state"], "META_SCHEDULED")
        self.assertEqual(still["meta_object_id"], object_id)

        published, fake_r3, _ = self.schedule()
        fake_r3.created[published["meta_object_id"]]["is_published"] = True
        later = CLOCK + timedelta(hours=2, seconds=12)
        service = self.service(transport=fake_r3, clock=lambda: later)
        with block_outbound_network():
            PublishQueue(service, transport=fake_r3).process_tenant(TENANT_A)
        posts = ContentPostRequests(service, transport=fake_r3)
        created = posts.create(TENANT_A, "editor-a", {
            "job_id": published["id"], "action": "post_delete", "reason": "go bai",
        })
        posts.decide(TENANT_A, "approver-a", created["id"], approve=True)
        fake_r3.raise_on_delete = ConnectionResetError("reset")
        fake_r3.get_fail_after_delete = (200, {})
        done = posts.execute(TENANT_A, "approver-a", created["id"])
        self.assertNotEqual(done["status"], "DONE")
        self.assertEqual(done["status"], "FAILED")
        self.assertEqual(done["result_code"], "delete_unknown")

    def test_r3_caption_disclosure_and_kill_does_not_delete_published(self) -> None:
        stored, fake, _ = self.schedule()
        fake.created[stored["meta_object_id"]]["is_published"] = True
        fake.created[stored["meta_object_id"]]["message"] = "Bài giới thiệu."
        fake.created[stored["meta_object_id"]]["is_ai_generated"] = True
        later = CLOCK + timedelta(hours=2, seconds=12)
        service = self.service(transport=fake, clock=lambda: later)
        with block_outbound_network():
            PublishQueue(service, transport=fake).process_tenant(TENANT_A)
        published = service.get_job(TENANT_A, "admin-a", stored["id"], client_id=CLIENT_A)
        self.assertEqual(published["state"], "PUBLISHED")
        ContentKill(service).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop"})
        fake.calls.clear()
        with block_outbound_network():
            PublishQueue(service, transport=fake).process_tenant(TENANT_A)
        self.assertFalse(any(call["method"] == "DELETE" for call in fake.calls))
        posts = ContentPostRequests(service, transport=fake)
        caption = posts.create(TENANT_A, "editor-a", {
            "job_id": stored["id"], "action": "post_caption_edit", "reason": "sua",
            "proposed_caption": "Caption moi",
        })
        posts.decide(TENANT_A, "approver-a", caption["id"], approve=True)
        done = posts.execute(TENANT_A, "approver-a", caption["id"])
        self.assertEqual(done["status"], "DONE")
        disclosure = posts.create(TENANT_A, "editor-a", {
            "job_id": stored["id"], "action": "ai_disclosure_remove", "reason": "nham",
        })
        posts.decide(TENANT_A, "approver-a", disclosure["id"], approve=True)
        removed = posts.execute(TENANT_A, "approver-a", disclosure["id"])
        self.assertEqual(removed["status"], "DONE")
        self.assertIs(fake.created[stored["meta_object_id"]].get("is_ai_generated"), False)

    def test_self_approve_is_refused(self) -> None:
        stored, fake, _ = self.schedule()
        fake.created[stored["meta_object_id"]]["is_published"] = True
        later = CLOCK + timedelta(hours=2, seconds=12)
        service = self.service(transport=fake, clock=lambda: later)
        with block_outbound_network():
            PublishQueue(service, transport=fake).process_tenant(TENANT_A)
        posts = ContentPostRequests(service, transport=fake)
        created = posts.create(TENANT_A, "editor-a", {
            "job_id": stored["id"], "action": "post_delete", "reason": "go",
        })
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_post_requests SET requested_by = 'approver-a' WHERE id = %s",
                (created["id"],),
            )
        with self.assertRaises(PublishError) as caught:
            posts.decide(TENANT_A, "approver-a", created["id"], approve=True)
        self.assertEqual(caught.exception.code, "self_approve_forbidden")
        fake.calls.clear()
        with self.assertRaises(PublishError):
            posts.execute(TENANT_A, "approver-a", created["id"])
        self.assertFalse(any(call["method"] == "DELETE" for call in fake.calls))

    def test_ig_container_held_and_r3_manual(self) -> None:
        item_id = self.item(channel="ig", fmt="photo", check=False)
        self.asset(item_id)
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        target_id = self.target(channel="ig")
        self.approve(item_id)
        job = self.enqueue(item_id, target_id)
        fake = FakeE9Graph()
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        mid = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertIn(mid["state"], {"CONTAINER_CREATED", "QUEUED", "ON_HOLD"})
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop"})
        fake.calls.clear()
        with block_outbound_network():
            PublishQueue(self.service(transport=fake), transport=fake).process_tenant(TENANT_A)
        held = self.service().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertNotEqual(held["state"], "FAILED")
        self.assertFalse(any(call["method"] == "DELETE" for call in fake.calls))
        ContentKill(self.service()).deactivate(TENANT_A, "approver-a", {"scope": "tenant", "reason": "xong"})
        later = CLOCK + timedelta(hours=2, seconds=5)
        service = self.service(transport=fake, clock=lambda: later)
        with block_outbound_network():
            PublishQueue(service, transport=fake).process_tenant(TENANT_A)
        published = service.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        if published["state"] == "PUBLISHED":
            posts = ContentPostRequests(service, transport=fake)
            created = posts.create(TENANT_A, "editor-a", {
                "job_id": job["id"], "action": "post_delete", "reason": "go ig",
            })
            posts.decide(TENANT_A, "approver-a", created["id"], approve=True)
            fake.calls.clear()
            done = posts.execute(TENANT_A, "approver-a", created["id"])
            self.assertEqual(done["status"], "MANUAL_REQUIRED")
            self.assertEqual(fake.calls, [])

    def test_rls_without_tenant_returns_no_rows(self) -> None:
        ContentKill(self.service()).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "a"})
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT count(*) FROM content_kill_actions")
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute("SELECT count(*) FROM content_post_requests")
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute("SELECT count(*) FROM meta_kill_switches WHERE level = 'K6'")
                self.assertEqual(cur.fetchone()[0], 0)
            conn.commit()
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
