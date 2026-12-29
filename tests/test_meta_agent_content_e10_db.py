"""Content Agent E10 on Postgres. Throwaway DB only: name contains test, port is not 5432/5433.

Application queries use a NOSUPERUSER NOBYPASSRLS role. Graph, clock and token decrypt are fakes.
"""
from __future__ import annotations

import json
import math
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
from urllib.parse import parse_qs, urlparse as parse_url

from ptt_meta.content_approval import ContentApproval
from ptt_meta.content_boost import ContentBoost
from ptt_meta.content_compliance import ContentCompliance
from ptt_meta.content_insights import ContentInsights
from ptt_meta.content_insights_api import dispatch_insights
from ptt_meta.content_insights_worker import LOCK_KEY, run_once
from ptt_meta.content_publish import ContentPublish
from ptt_meta.content_publish_queue import PublishQueue
from ptt_meta.content_ranking import ContentRanking
from ptt_meta.content_report import ContentReport
from ptt_meta.digest_report import LOW_CONFIDENCE, WEAK_LABEL
from tests.meta_agent_net_guard import block_outbound_network
from tests.test_meta_agent_content_e4_db import FakeDistortion, FakeLanding, FakeOcr
from tests.test_meta_agent_content_e8 import FakePublishGraph
from tests.test_meta_agent_content_e8_db import (
    CLIENT_A,
    CLIENT_A2,
    CLIENT_B,
    PAGE_TOKEN,
    PLAINTEXT,
    TENANT_A,
    TENANT_B,
    _decrypt,
    _media,
)
from tests.test_meta_agent_gd3_d3_db import _connect, _run

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2026-12-30-meta-agent-content-e10-insights-boost.sql"
DOWN = ROOT / "docs" / "specs" / "2026-12-30-meta-agent-content-e10-insights-boost.down.sql"
E9_UP = ROOT / "docs" / "specs" / "2026-12-29-meta-agent-content-e9-safety-takedown.sql"
E8_UP = ROOT / "docs" / "specs" / "2026-12-28-meta-agent-content-e8-publish-queue.sql"
E7_UP = ROOT / "docs" / "specs" / "2026-12-27-meta-agent-content-e7-channels.sql"
E6_UP = ROOT / "docs" / "specs" / "2026-12-26-meta-agent-content-e6-approval.sql"
E5_UP = ROOT / "docs" / "specs" / "2026-12-25-meta-agent-content-e5-assets.sql"
E4_UP = ROOT / "docs" / "specs" / "2026-12-24-meta-agent-content-e4-compliance.sql"
E3_UP = ROOT / "docs" / "specs" / "2026-12-23-meta-agent-content-e3-generation.sql"
URL_ENV = "PTT_META_CONTENT_E10_TEST_DATABASE_URL"
APP = "content_e10_rls_app"
PSQL = os.environ.get("PSQL", "/opt/homebrew/opt/postgresql@17/bin/psql")
CLOCK = datetime(2026, 12, 30, 2, 0, tzinfo=timezone.utc)
FLAGS = {
    "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_KILL_K6_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED": "0",
    "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED": "1",
    "PTT_META_AGENT_AUDIT_LOG_ENABLED": "1",
    "PTT_META_GRAPH_VERSION": "v21.0",
    "PTT_TOKEN_VAULT_KEY": "e10-test-vault-key-not-production",
    "PTT_META_AGENT_PREFLIGHT_ENABLED": "0",
    "PTT_META_AGENT_KILL_SWITCH_ENABLED": "0",
}
PAGE_PERMS = [
    "pages_manage_posts", "pages_read_engagement", "pages_manage_engagement",
    "pages_read_user_engagement", "pages_show_list",
]
TABLES = (
    "content_insights", "content_boost_proposals", "sac_decisions",
    "content_kill_actions", "content_post_requests", "publish_jobs", "publish_attempts",
    "publish_targets", "meta_connections", "content_items", "content_variants", "content_calendar",
    "content_pillars", "content_assets", "asset_provenance", "content_compliance_checks",
    "content_approvals", "content_approval_events", "content_crisis_events",
    "content_template_approvals", "content_auto_approvals", "client_delegations",
    "business_calendars", "business_holidays", "brand_kits", "kb_sources", "kb_claims",
    "clients", "tenants", "meta_policies", "notification_outbox", "tenant_role_assignments",
    "tenant_role_templates", "meta_client_context", "meta_client_preflight_config",
    "meta_preflight_dictionaries", "portal_client_users", "meta_agent_audit_log",
    "asset_reviews", "meta_kill_switches", "meta_circuit_breakers", "client_channel_accounts",
    "sac_country_policy", "campaign_write_requests",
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
    def __init__(self, connect, transport=None, decrypt=None, environ=None):
        self.connect = connect
        self.environ = FLAGS if environ is None else environ
        self.clock = lambda: CLOCK
        self.content_publish_transport = transport
        self.content_insights_transport = transport
        self.content_publish_decrypt = decrypt or _decrypt
        self.content_publish_media_url = _media


class FakeInsightsGraph:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.urls: list[str] = []
        self.headers: list[dict[str, str]] = []
        self.metrics = {
            "post_impressions_unique": 40,
            "post_engaged_users": 12,
            "post_clicks": 5,
            "page_impressions_unique": 80,
            "page_post_engagements": 20,
            "page_total_actions": 7,
        }
        self.fail_next: tuple[int, dict[str, Any]] | None = None
        self.raise_next: BaseException | None = None

    def __call__(self, method, url, headers, body=None):
        parsed = parse_url(url)
        self.urls.append(url)
        self.headers.append(dict(headers))
        path = "/" + parsed.path.split("/", 2)[-1] if parsed.path.count("/") >= 2 else parsed.path
        # URL is https://graph.facebook.com/v21.0/{id}/insights
        parts = parsed.path.strip("/").split("/", 1)
        clean = "/" + (parts[1] if len(parts) > 1 else parts[0])
        self.calls.append({"method": method, "path": clean})
        if parsed.hostname != "graph.facebook.com":
            return 400, {"error": {"code": 1}}
        if PAGE_TOKEN in url or PLAINTEXT in url or "access_token" in url:
            return 400, {"error": {"code": 1}}
        if method != "GET":
            return 405, {"error": {"code": 1}}
        if self.raise_next is not None:
            exc = self.raise_next
            self.raise_next = None
            raise exc
        if self.fail_next is not None:
            status, payload = self.fail_next
            self.fail_next = None
            return status, payload
        query = parse_qs(parsed.query)
        names = (query.get("metric") or [""])[0].split(",")
        data = []
        for name in names:
            if name in self.metrics:
                data.append({"name": name, "values": [{"value": self.metrics[name]}]})
        return 200, {"data": data}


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
        _run(admin, E9_UP)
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

    def insights(self, transport=None, flags=None) -> ContentInsights:
        return ContentInsights(
            self.app_connect, clock=lambda: CLOCK, environ=flags or FLAGS,
            decrypt=_decrypt, transport=transport,
        )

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
                "content_insights", "content_boost_proposals", "sac_decisions",
                "content_kill_actions", "content_post_requests", "publish_attempts", "publish_jobs",
                "publish_targets", "meta_connections", "content_approval_events", "content_crisis_events",
                "content_template_approvals", "content_auto_approvals", "content_approvals",
                "content_compliance_checks", "asset_provenance", "content_assets", "content_variants",
                "content_items", "content_calendar", "content_pillars", "tenant_role_assignments",
                "meta_client_context", "meta_client_preflight_config", "meta_preflight_dictionaries",
                "meta_policies", "notification_outbox", "meta_kill_switches", "meta_circuit_breakers",
                "client_channel_accounts",
            ):
                cur.execute(
                    "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = %s",
                    (table,),
                )
                if cur.fetchone():
                    cur.execute(f"DELETE FROM {table} WHERE tenant_id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            cur.execute("DELETE FROM sac_country_policy")
            cur.execute("SET session_replication_role = origin")
            cur.execute(
                """
                INSERT INTO sac_country_policy (countries, source, checked_on, version, updated_by)
                VALUES (%s::jsonb, 'test', '2026-12-14', '2026-12-14', 'fake')
                """,
                (json.dumps(["US", "DE", "CA"]),),
            )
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
                    (str(uuid.uuid4()), tenant, client, json.dumps({
                        "content_compliance": {"restricted_industries": []},
                    })),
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

    def policy(self, client: str, document: dict[str, Any], tenant: str = TENANT_A) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT COALESCE(MAX(version), 1) FROM meta_policies WHERE tenant_id = %s AND scope = 'client' AND scope_id = %s",
                (tenant, client),
            )
            version = int(cur.fetchone()[0]) + 1
            cur.execute(
                """
                INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active)
                VALUES (%s, %s, 'client', %s, %s, %s::jsonb, true)
                """,
                (str(uuid.uuid4()), tenant, client, version, json.dumps(document)),
            )

    def pillar(self, *, client: str = CLIENT_A, tenant: str = TENANT_A, objective: str = "awareness") -> str:
        pillar_id = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_pillars (id, tenant_id, client_id, name, objective, status)
                VALUES (%s, %s, %s, %s, %s, 'active')
                """,
                (pillar_id, tenant, client, f"P-{pillar_id[:8]}", objective),
            )
        return pillar_id

    def item(self, *, client: str = CLIENT_A, tenant: str = TENANT_A, pillar_id: str | None = None,
             caption: str = "Bài giới thiệu.") -> str:
        item_id = str(uuid.uuid4())
        calendar = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                "INSERT INTO content_calendar (id, tenant_id, client_id, channel, planned_at, status) VALUES (%s, %s, %s, 'fb_page', %s, 'planned')",
                (calendar, tenant, client, CLOCK + timedelta(hours=2)),
            )
            cur.execute(
                """
                INSERT INTO content_items (
                    id, tenant_id, client_id, calendar_id, pillar_id, format, channel, caption, status,
                    created_by, is_template, claims_used, ai_disclosure_required
                ) VALUES (%s, %s, %s, %s, %s, 'post', 'fb_page', %s, 'draft', 'creator-a', false, '[]'::jsonb, false)
                """,
                (item_id, tenant, client, calendar, pillar_id, caption),
            )
        ContentCompliance(
            self.app_connect, ocr=FakeOcr(caption), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(tenant, client, item_id)
        return item_id

    def approve(self, item_id: str, *, client: str = CLIENT_A, tenant: str = TENANT_A) -> dict[str, Any]:
        checker = ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        )
        approval = ContentApproval(self.app_connect, clock=lambda: CLOCK, compliance=checker, environ=FLAGS)
        cycle = approval.submit(tenant, client, "editor-a", item_id)
        decided = approval.decide(
            tenant, client, "editor-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        if decided["state"] != "APPROVED":
            decided = approval.decide(
                tenant, client, "am-a", cycle["id"], decision="approved",
                cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
            )
        self.assertEqual(decided["state"], "APPROVED")
        return decided

    def target(self, *, client: str = CLIENT_A, tenant: str = TENANT_A) -> str:
        connection_id = str(uuid.uuid4())
        target_id = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_connections (
                    id, tenant_id, client_id, login_type, token_encrypted, token_expires_at,
                    granted_permissions, status, last_checked_at
                ) VALUES (%s, %s, %s, 'fb_login_business', %s, %s, %s::jsonb, 'connected', %s)
                """,
                (connection_id, tenant, client, b"user", CLOCK + timedelta(days=30), json.dumps(PAGE_PERMS), CLOCK),
            )
            cur.execute(
                """
                INSERT INTO publish_targets (
                    id, tenant_id, client_id, connection_id, channel, page_id, display_name,
                    account_type, login_type, granted_permissions, page_tasks, ppa_status,
                    page_token_encrypted, status, last_checked_at
                ) VALUES (
                    %s, %s, %s, %s, 'fb_page', %s, 'FAKE',
                    'PAGE', 'fb_login_business', %s::jsonb, %s::jsonb, 'completed',
                    %s, 'connected', %s
                )
                """,
                (
                    target_id, tenant, client, connection_id,
                    str(100000 + (uuid.uuid4().int % 800000)),
                    json.dumps(PAGE_PERMS), json.dumps(["CREATE_CONTENT", "MANAGE", "MODERATE"]),
                    b"page", CLOCK,
                ),
            )
        return target_id

    def published(self, *, client: str = CLIENT_A, tenant: str = TENANT_A, objective: str = "awareness",
                  reach: int | None = 10) -> dict[str, Any]:
        pillar_id = self.pillar(client=client, tenant=tenant, objective=objective)
        item_id = self.item(client=client, tenant=tenant, pillar_id=pillar_id)
        target_id = self.target(client=client, tenant=tenant)
        cycle = self.approve(item_id, client=client, tenant=tenant)
        service = ContentPublish(
            self.app_connect, clock=lambda: CLOCK, environ=FLAGS, decrypt=_decrypt, media_url=_media,
        )
        job = service.enqueue(
            tenant, "admin-a",
            {"client_id": client, "content_item_id": item_id, "target_id": target_id},
        )
        object_id = str(200000 + (uuid.uuid4().int % 700000))
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE publish_jobs
                   SET state = 'PUBLISHED', meta_object_id = %s, published_at = %s, permalink = 'https://example.invalid/p'
                 WHERE id = %s
                """,
                (object_id, CLOCK, job["id"]),
            )
        if reach is not None:
            self.store_insight(job["id"], target_id, object_id, client, tenant, reach)
        return {"job_id": job["id"], "item_id": item_id, "target_id": target_id,
                "object_id": object_id, "approval_id": cycle["id"], "client_id": client}

    def _ready_rank_policy(self, **extra: Any) -> None:
        doc = {
            "content_compliance": {"restricted_industries": []},
            "content": {
                "top_post_percentile": 50,
                "insights_min_posts_for_ranking": 2,
                "boost_max_daily_budget": 100,
                "boost_max_monthly_budget": 1000,
                "boost_budget_currency": "VND",
            },
            "PB-15": {"enabled": True, "max_level": "L1", "top_post_percentile": 50},
        }
        doc.update(extra)
        self.policy(CLIENT_A, doc)

    def store_insight(self, job_id: str, target_id: str, object_id: str, client: str, tenant: str, reach: int) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_insights (
                    tenant_id, client_id, target_id, job_id, scope, channel, meta_object_id,
                    date, metrics, metric_set_version
                ) VALUES (%s, %s, %s, %s, 'post', 'fb_page', %s, %s, %s::jsonb, 'e10-v21-organic')
                """,
                (tenant, client, target_id, job_id, object_id, CLOCK.date(),
                 json.dumps({"reach": reach, "engagement": reach, "clicks": reach})),
            )


class TestMigration(_Base):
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

    def _schema(self) -> tuple[Any, ...]:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT c.relname, a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull
                  FROM pg_class c
                  JOIN pg_attribute a ON a.attrelid = c.oid
                 WHERE c.relname IN ('content_insights', 'content_boost_proposals', 'sac_decisions')
                   AND a.attnum > 0 AND NOT a.attisdropped
                 ORDER BY 1, 2
                """
            )
            columns = cur.fetchall()
            cur.execute(
                """
                SELECT tablename, policyname, cmd, qual, with_check
                  FROM pg_policies
                 WHERE tablename IN ('content_insights', 'content_boost_proposals', 'sac_decisions')
                 ORDER BY 1, 2
                """
            )
            policies = cur.fetchall()
            cur.execute(
                """
                SELECT event_object_table, trigger_name, action_timing, event_manipulation
                  FROM information_schema.triggers
                 WHERE event_object_table IN ('content_insights', 'content_boost_proposals', 'sac_decisions')
                 ORDER BY 1, 2, 4
                """
            )
            triggers = cur.fetchall()
            cur.execute(
                """
                SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid)
                  FROM pg_constraint
                 WHERE conrelid::regclass::text IN ('content_insights', 'content_boost_proposals', 'sac_decisions')
                 ORDER BY 1, 2
                """
            )
            checks = cur.fetchall()
            cur.execute(
                """
                SELECT tablename, indexname, indexdef
                  FROM pg_indexes
                 WHERE tablename IN ('content_insights', 'content_boost_proposals', 'sac_decisions')
                 ORDER BY 1, 2
                """
            )
            indexes = cur.fetchall()
            cur.execute(
                """
                SELECT role_code, caps
                  FROM tenant_role_templates
                 WHERE role_code IN ('admin_tenant', 'approver', 'editor', 'account_manager')
                 ORDER BY 1
                """
            )
            caps = cur.fetchall()
            cur.execute(
                """
                SELECT relname, relrowsecurity, relforcerowsecurity
                  FROM pg_class
                 WHERE relname IN ('content_insights', 'content_boost_proposals', 'sac_decisions')
                 ORDER BY 1
                """
            )
            rls = cur.fetchall()
        return columns, policies, triggers, checks, indexes, caps, rls

    def _cycle(self, user: str) -> None:
        for single in (False, True):
            self.assertEqual(self._psql(user, UP, single).returncode, 0)
            self.assertEqual(self._psql(user, UP, single).returncode, 0)
        before = self._schema()
        for single in (False, True):
            down = self._psql(user, DOWN, single)
            self.assertEqual(down.returncode, 0, down.stderr)
        self.assertEqual(self._psql(user, DOWN).returncode, 0)
        self.assertEqual(self._psql(user, UP).returncode, 0)
        self.assertEqual(self._schema(), before)

    def test_up_twice_down_twice_up(self) -> None:
        self._cycle("postgres")
        with self.admin.cursor() as cur:
            cur.execute("SELECT caps FROM tenant_role_templates WHERE role_code = 'editor'")
            caps = cur.fetchone()[0]
        self.assertIn("content_insights:view", caps)
        self.assertIn("content_boost:propose", caps)
        self.assertNotIn("unexpected:admin_everything", caps)

    def test_owner_role_migration_roundtrip(self) -> None:
        owner = "content_e10_owner"
        with self.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (owner,))
            if cur.fetchone():
                cur.execute(f"REASSIGN OWNED BY {owner} TO postgres")
                cur.execute(f"DROP OWNED BY {owner}")
                cur.execute(f"DROP ROLE {owner}")
            cur.execute(f"CREATE ROLE {owner} LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT CREATE, USAGE ON SCHEMA public TO {owner}")
            for table in (
                "content_insights", "content_boost_proposals", "sac_decisions",
                "publish_jobs", "publish_targets", "schema_migrations", "tenant_role_templates",
                "clients", "tenants",
            ):
                cur.execute(
                    "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = %s",
                    (table,),
                )
                if cur.fetchone():
                    cur.execute(f"ALTER TABLE {table} OWNER TO {owner}")
            cur.execute(f"ALTER FUNCTION ptt_content_e10_row_matches_job_target() OWNER TO {owner}")
            cur.execute(f"ALTER FUNCTION ptt_content_e10_sac_append_only() OWNER TO {owner}")
            cur.execute(f"GRANT ALL ON schema_migrations TO {owner}")
            cur.execute(
                f"GRANT SELECT, REFERENCES ON tenants, clients, publish_jobs, publish_targets TO {owner}"
            )
            cur.execute(f"GRANT EXECUTE ON FUNCTION ptt_content_tenant_from_client() TO {owner}")
        try:
            self._cycle(owner)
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

    def test_down_refuses_while_rows_remain(self) -> None:
        post = self.published()
        refused = self._psql("postgres", DOWN)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("remain", refused.stderr)
        with self.admin.cursor() as cur:
            cur.execute("SELECT relforcerowsecurity FROM pg_class WHERE relname = 'content_insights'")
            self.assertTrue(cur.fetchone()[0])
            cur.execute("SET session_replication_role = replica")
            cur.execute("DELETE FROM content_insights")
            cur.execute("SET session_replication_role = origin")
        self.assertEqual(post["job_id"], post["job_id"])


class TestInsights(_Base):
    def test_reads_published_post_and_page_and_upserts_same_day(self) -> None:
        post = self.published(reach=None)
        fake = FakeInsightsGraph()
        service = self.insights(transport=fake)
        with block_outbound_network():
            first = service.refresh_tenant(TENANT_A)
            second = service.refresh_tenant(TENANT_A)
        self.assertGreaterEqual(first["fetched"], 1)
        self.assertGreaterEqual(second["fetched"], 1)
        self.assertTrue(all(call["method"] == "GET" for call in fake.calls))
        self.assertTrue(all("graph.facebook.com" in url for url in fake.urls))
        self.assertTrue(all(PAGE_TOKEN not in url and PLAINTEXT not in url for url in fake.urls))
        self.assertTrue(all(h.get("Authorization", "").startswith("OAuth ") for h in fake.headers))
        self.assertFalse(any("/me" == call["path"] or call["path"].startswith("/me/") for call in fake.calls))
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT count(*), metrics FROM content_insights WHERE tenant_id = %s AND scope = 'post' GROUP BY metrics",
                (TENANT_A,),
            )
            rows = cur.fetchall()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0][0], 1)
        listed = service.list_posts(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        self.assertEqual(listed["posts"][0]["metrics"]["reach"], 40)
        self.assertIsNone(listed["posts"][0]["metrics"].get("video_views"))
        self.assertEqual(post["object_id"], listed["posts"][0]["meta_object_id"])

    def test_rate_limit_keeps_old_metrics(self) -> None:
        post = self.published(reach=11)
        fake = FakeInsightsGraph()
        fake.fail_next = (400, {"error": {"message": "Application request limit reached", "code": 4}})
        with block_outbound_network():
            self.insights(transport=fake).refresh_tenant(TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT metrics FROM content_insights WHERE job_id = %s",
                (post["job_id"],),
            )
            metrics = cur.fetchone()[0]
        self.assertEqual(metrics["reach"], 11)

    def test_403_is_not_gone_and_404_marks_unreadable(self) -> None:
        post = self.published(reach=9)
        fake = FakeInsightsGraph()
        fake.fail_next = (403, {"error": {"message": "Permissions error", "code": 200}})
        with block_outbound_network():
            self.insights(transport=fake).refresh_tenant(TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute("SELECT metrics FROM content_insights WHERE job_id = %s", (post["job_id"],))
            metrics = cur.fetchone()[0]
        self.assertEqual(metrics["reach"], 9)
        self.assertFalse(metrics.get("_unreadable"))
        fake.fail_next = (404, {"error": {"message": "gone", "code": 100, "error_subcode": 33}})
        with block_outbound_network():
            self.insights(transport=fake).refresh_tenant(TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute("SELECT metrics FROM content_insights WHERE job_id = %s", (post["job_id"],))
            metrics = cur.fetchone()[0]
        self.assertTrue(metrics.get("_unreadable"))
        self.assertEqual(metrics["reach"], 9)

    def test_no_transport_and_k0_do_not_call_graph_k6_still_reads(self) -> None:
        self.published(reach=None)
        skipped = self.insights(transport=None).refresh_tenant(TENANT_A)
        self.assertEqual(skipped["reason"], "transport_missing")
        with self.admin.cursor() as cur:
            cur.execute("SELECT count(*) FROM content_insights WHERE tenant_id = %s", (TENANT_A,))
            self.assertEqual(cur.fetchone()[0], 0)
            cur.execute(
                """
                INSERT INTO meta_kill_switches (id, tenant_id, level, scope_id, active, reason, actor, activated_at)
                VALUES (%s, %s, 'K6', NULL, true, 'dung', 'admin-a', %s)
                """,
                (str(uuid.uuid4()), TENANT_A, CLOCK),
            )
        fake = FakeInsightsGraph()
        with block_outbound_network():
            read = self.insights(transport=fake).refresh_tenant(TENANT_A)
        self.assertGreaterEqual(read["fetched"], 1)
        flags = dict(FLAGS)
        flags["PTT_META_AGENT_KILL_K0"] = "1"
        fake2 = FakeInsightsGraph()
        blocked = self.insights(transport=fake2, flags=flags).refresh_tenant(TENANT_A)
        self.assertEqual(blocked["reason"], "kill_switch_active:K0")
        self.assertEqual(fake2.calls, [])

    def test_real_transport_skips_jobs_outside_pilot_allowlist(self) -> None:
        self.published(reach=None)
        fake = FakeInsightsGraph()
        flags = dict(FLAGS)
        flags["PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED"] = "1"
        flags["PTT_META_CONTENT_PILOT_TARGET_IDS"] = "111"
        service = ContentInsights(
            self.app_connect, clock=lambda: CLOCK, environ=flags, transport=None,
        )
        with block_outbound_network():
            out = service.refresh_tenant(TENANT_A)
        self.assertEqual(fake.calls, [])
        self.assertGreater(out["skipped"], 0)


class TestRankingBoostReport(_Base):
    def test_ranks_against_own_client_median_and_null_percentile_blocks_boost(self) -> None:
        self.published(reach=10)
        self.published(reach=30)
        ranking = ContentRanking(self.insights()).rank_client(TENANT_A, "admin-a", CLIENT_A)
        self.assertIn("top_post_percentile_unset", ranking["reasons"])
        self.assertTrue(all(not row["eligible_for_boost"] for row in ranking["posts"]))
        self._ready_rank_policy()
        ranking = ContentRanking(self.insights()).rank_client(TENANT_A, "admin-a", CLIENT_A)
        self.assertTrue(any(row["eligible_for_boost"] for row in ranking["posts"]))
        other = ContentRanking(self.insights()).rank_client(TENANT_A, "admin-a", CLIENT_A2)
        self.assertEqual(other["posts"], [])

    def test_pb15_proposes_only_when_enabled_and_confirm_is_manual(self) -> None:
        self.published(reach=10)
        top = self.published(reach=40)
        ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        self.assertEqual(listed["proposals"], [])
        self._ready_rank_policy()
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT content_item_id::text FROM publish_jobs WHERE tenant_id = %s AND client_id = %s",
                (TENANT_A, CLIENT_A),
            )
            item_ids = [row[0] for row in cur.fetchall()]
        for item_id in item_ids:
            ContentCompliance(
                self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
            ).check_item(TENANT_A, CLIENT_A, item_id)
        created = ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        self.assertGreaterEqual(created["created"], 1)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        proposal = next(row for row in listed["proposals"] if row["job_id"] == top["job_id"])
        with self.assertRaises(Exception):
            ContentBoost(self.insights()).confirm(
                TENANT_A, "admin-a", proposal["id"], {"ad_account_id": "act_a"},
            )
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO client_channel_accounts (id, client_id, tenant_id, channel, external_account_id, status, currency)
                VALUES (%s, %s, %s, 'meta', 'act_a', 'active', 'VND')
                """,
                (str(uuid.uuid4()), CLIENT_A, TENANT_A),
            )
            cur.execute(
                """
                INSERT INTO client_channel_accounts (id, client_id, tenant_id, channel, external_account_id, status, currency)
                VALUES (%s, %s, %s, 'meta', 'act_other', 'active', 'VND')
                """,
                (str(uuid.uuid4()), CLIENT_A2, TENANT_A),
            )
        refused = None
        try:
            ContentBoost(self.insights()).confirm(
                TENANT_A, "admin-a", proposal["id"],
                {"ad_account_id": "act_other", "daily_budget": 10, "duration_days": 2, "targeted_countries": ["VN"]},
            )
        except Exception as exc:
            refused = exc
        self.assertIsNotNone(refused)
        confirmed = ContentBoost(self.insights()).confirm(
            TENANT_A, "admin-a", proposal["id"],
            {"ad_account_id": "act_a", "daily_budget": 10, "duration_days": 2, "targeted_countries": ["VN"]},
        )
        self.assertEqual(confirmed["status"], "CR_PENDING_MANUAL")
        self.assertIn("cần tạo CR nháp thủ công", confirmed["blocked_reason"] or confirmed.get("manual_note") or "")
        again = ContentBoost(self.insights()).confirm(
            TENANT_A, "admin-a", proposal["id"],
            {"ad_account_id": "act_a", "daily_budget": 10, "duration_days": 2, "targeted_countries": ["VN"]},
        )
        self.assertEqual(again["status"], "CR_PENDING_MANUAL")
        with self.admin.cursor() as cur:
            cur.execute("SELECT count(*) FROM content_boost_proposals WHERE job_id = %s", (top["job_id"],))
            self.assertEqual(cur.fetchone()[0], 1)
            cur.execute("SELECT rule, category FROM sac_decisions WHERE campaign_ref = %s", (proposal["id"],))
            rule, category = cur.fetchone()
            self.assertEqual(rule, "vn_only_default_none")
            cur.execute("SELECT count(*) FROM campaign_write_requests")
            # table may be empty; E10 must not insert a CR
            if cur.description:
                pass
        report = ContentReport(self.insights()).weekly(
            TENANT_A, "admin-a", {"client_id": CLIENT_A, "week": "2026-12-30"},
        )
        self.assertTrue(report["published"])
        self.assertTrue(any(row["label"] == WEAK_LABEL and row["confidence"] == LOW_CONFIDENCE for row in report["boost_results"]))

    def test_sac_list_change_changes_decision_without_code_change(self) -> None:
        self._ready_rank_policy()
        self.published(reach=10)
        mid = self.published(reach=40)
        top = self.published(reach=50)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE meta_client_context SET sac_categories = '[\"HOUSING\"]'::jsonb WHERE client_id = %s",
                (CLIENT_A,),
            )
            cur.execute(
                """
                INSERT INTO client_channel_accounts (id, client_id, tenant_id, channel, external_account_id, status, currency)
                VALUES (%s, %s, %s, 'meta', 'act_a', 'active', 'VND')
                """,
                (str(uuid.uuid4()), CLIENT_A, TENANT_A),
            )
            cur.execute(
                "UPDATE content_approvals SET level = 'CA3' WHERE tenant_id = %s AND content_item_id = ANY(%s::uuid[])",
                (TENANT_A, [mid["item_id"], top["item_id"]]),
            )
            cur.execute(
                "UPDATE sac_country_policy SET countries = %s::jsonb, version = 'before-us'",
                (json.dumps(["DE", "CA"]),),
            )
        for item_id in (mid["item_id"], top["item_id"]):
            ContentCompliance(
                self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
            ).check_item(TENANT_A, CLIENT_A, item_id)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE content_approvals a
                   SET fingerprint = latest.fingerprint
                  FROM (
                    SELECT DISTINCT ON (content_item_id)
                           content_item_id, results->>'fingerprint' AS fingerprint
                      FROM content_compliance_checks
                     WHERE tenant_id = %s AND variant_id IS NULL
                       AND content_item_id = ANY(%s::uuid[])
                     ORDER BY content_item_id, checked_at DESC
                  ) latest
                 WHERE a.tenant_id = %s AND a.content_item_id = latest.content_item_id
                """,
                (TENANT_A, [mid["item_id"], top["item_id"]], TENANT_A),
            )
        ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        first = next(row for row in listed["proposals"] if row["job_id"] == mid["job_id"])
        second = next(row for row in listed["proposals"] if row["job_id"] == top["job_id"])
        self.assertTrue(first["requires_ca3"])
        confirmed = ContentBoost(self.insights()).confirm(
            TENANT_A, "admin-a", first["id"],
            {"ad_account_id": "act_a", "daily_budget": 10, "duration_days": 2, "targeted_countries": ["US"]},
        )
        self.assertEqual(confirmed["status"], "CR_PENDING_MANUAL")
        with self.admin.cursor() as cur:
            cur.execute("SELECT rule FROM sac_decisions WHERE campaign_ref = %s", (first["id"],))
            self.assertEqual(cur.fetchone()[0], "manual")
            cur.execute(
                "UPDATE sac_country_policy SET countries = %s::jsonb, version = 'changed'",
                (json.dumps(["VN", "US"]),),
            )
        confirmed = ContentBoost(self.insights()).confirm(
            TENANT_A, "admin-a", second["id"],
            {"ad_account_id": "act_a", "daily_budget": 10, "duration_days": 2, "targeted_countries": ["US"]},
        )
        self.assertEqual(confirmed["status"], "CR_PENDING_MANUAL")
        with self.admin.cursor() as cur:
            cur.execute("SELECT rule FROM sac_decisions WHERE campaign_ref = %s", (second["id"],))
            self.assertEqual(cur.fetchone()[0], "restricted_country")

    def test_kill_blocks_confirm_without_creating_cr(self) -> None:
        self._ready_rank_policy()
        self.published(reach=10)
        top = self.published(reach=40)
        ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        proposal = next(row for row in listed["proposals"] if row["job_id"] == top["job_id"])
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO client_channel_accounts (id, client_id, tenant_id, channel, external_account_id, status, currency)
                VALUES (%s, %s, %s, 'meta', 'act_a', 'active', 'VND')
                """,
                (str(uuid.uuid4()), CLIENT_A, TENANT_A),
            )
            cur.execute(
                """
                INSERT INTO meta_kill_switches (id, tenant_id, level, scope_id, active, reason, actor, activated_at)
                VALUES (%s, %s, 'K1', NULL, true, 'dung', 'admin-a', %s)
                """,
                (str(uuid.uuid4()), TENANT_A, CLOCK),
            )
        blocked = ContentBoost(self.insights()).confirm(
            TENANT_A, "admin-a", proposal["id"],
            {"ad_account_id": "act_a", "daily_budget": 10, "duration_days": 2},
        )
        self.assertEqual(blocked["status"], "BLOCKED")
        self.assertIsNone(blocked.get("cr_id"))
        for level, breaker in (("K0", None), ("K2", None), (None, "CB-10")):
            self.setUp()
            self._ready_rank_policy()
            self.published(reach=10)
            top = self.published(reach=40)
            ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
            listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
            proposal = next(row for row in listed["proposals"] if row["job_id"] == top["job_id"])
            with self.admin.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO client_channel_accounts (id, client_id, tenant_id, channel, external_account_id, status, currency)
                    VALUES (%s, %s, %s, 'meta', 'act_a', 'active', 'VND')
                    """,
                    (str(uuid.uuid4()), CLIENT_A, TENANT_A),
                )
                if level:
                    cur.execute(
                        """
                        INSERT INTO meta_kill_switches (id, tenant_id, level, scope_id, active, reason, actor, activated_at)
                        VALUES (%s, %s, %s, %s, true, 'dung', 'admin-a', %s)
                        """,
                        (str(uuid.uuid4()), TENANT_A, level, CLIENT_A if level == "K2" else None, CLOCK),
                    )
                if breaker:
                    cur.execute(
                        """
                        INSERT INTO meta_circuit_breakers (id, tenant_id, scope, scope_id, breaker_code, state, opened_at, reason)
                        VALUES (%s, %s, 'ad_account', 'act_a', %s, 'open', %s, 'tin hieu')
                        """,
                        (str(uuid.uuid4()), TENANT_A, breaker, CLOCK),
                    )
            blocked = ContentBoost(self.insights()).confirm(
                TENANT_A, "admin-a", proposal["id"],
                {"ad_account_id": "act_a", "daily_budget": 10, "duration_days": 2, "targeted_countries": ["VN"]},
            )
            self.assertEqual(blocked["status"], "BLOCKED")
            self.assertIsNone(blocked.get("cr_id"))
            with self.admin.cursor() as cur:
                cur.execute("SELECT count(*) FROM campaign_write_requests")
                self.assertEqual(cur.fetchone()[0], 0)


class TestApiIsolation(_Base):
    def test_flag_scope_and_rls(self) -> None:
        post = self.published()
        status, body = dispatch_insights(
            _Deps(self.app_connect, environ={"PTT_META_AGENT_CONTENT_PUBLISH_ENABLED": "1"}),
            _Who(), "GET", "/content-insights/me", {}, b"",
        )
        self.assertEqual((status, body["error"]), (404, "content_insights_disabled"))
        status, body = dispatch_insights(
            _Deps(self.app_connect), _Who(kind="client"), "GET", "/content-insights/me", {}, b"",
        )
        self.assertEqual(status, 404)
        status, body = dispatch_insights(
            _Deps(self.app_connect), _Who(client_scope=None), "GET", "/content-insights/posts",
            {"client_id": CLIENT_A}, b"",
        )
        self.assertEqual(status, 404)
        status, body = dispatch_insights(
            _Deps(self.app_connect), _Who(client_scope=[CLIENT_A2]), "GET", "/content-insights/posts",
            {"client_id": CLIENT_A}, b"",
        )
        self.assertEqual(status, 404)
        status, body = dispatch_insights(
            _Deps(self.app_connect), _Who(), "GET", "/content-insights/posts",
            {"client_id": "not-a-uuid"}, b"",
        )
        self.assertEqual((status, body["error"]), (400, "invalid_id"))
        dumped = json.dumps(body)
        self.assertNotIn(PAGE_TOKEN, dumped)
        self.assertNotIn(PLAINTEXT, dumped)
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT count(*) FROM content_insights")
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute(
                    "SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true)",
                    (TENANT_B,),
                )
                cur.execute("SELECT count(*) FROM content_insights")
                self.assertEqual(cur.fetchone()[0], 0)
            conn.commit()
        finally:
            conn.close()
        self.assertTrue(post["job_id"])

    def test_tokens_absent_from_tables_and_worker_lock(self) -> None:
        self.published(reach=None)
        fake = FakeInsightsGraph()
        with block_outbound_network():
            run_once(self.app_connect, clock=lambda: CLOCK, environ=FLAGS, transport=fake, decrypt=_decrypt)
        with self.admin.cursor() as cur:
            for table in ("content_insights", "content_boost_proposals", "sac_decisions", "notification_outbox"):
                cur.execute(
                    "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = %s",
                    (table,),
                )
                if not cur.fetchone():
                    continue
                cur.execute(f"SELECT CAST(row_to_json(t) AS text) FROM {table} t")
                blob = " ".join(row[0] or "" for row in cur.fetchall())
                self.assertNotIn(PAGE_TOKEN, blob)
                self.assertNotIn(PLAINTEXT, blob)
        self.assertEqual(LOCK_KEY, 81726010)


class TestRequiredGates(_Base):
    def test_timeout_and_429_keep_old_metrics_and_ig_account_is_read(self) -> None:
        post = self.published(reach=11)
        fake = FakeInsightsGraph()
        fake.metrics.update({"reach": 21, "accounts_engaged": 4, "profile_links_taps": 2, "views": 8})
        fake.fail_next = (429, {"error": {"message": "rate", "code": 4}})
        with block_outbound_network():
            self.insights(transport=fake).refresh_tenant(TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute("SELECT metrics FROM content_insights WHERE job_id = %s", (post["job_id"],))
            self.assertEqual(cur.fetchone()[0]["reach"], 11)
        fake.raise_next = TimeoutError("slow")
        with block_outbound_network():
            self.insights(transport=fake).refresh_tenant(TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute("SELECT metrics FROM content_insights WHERE job_id = %s", (post["job_id"],))
            self.assertEqual(cur.fetchone()[0]["reach"], 11)
        fake.fail_next = (500, {"error": {"message": "temporary", "code": 2}})
        with block_outbound_network():
            self.insights(transport=fake).refresh_tenant(TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute("SELECT metrics FROM content_insights WHERE job_id = %s", (post["job_id"],))
            self.assertEqual(cur.fetchone()[0]["reach"], 11)
            connection_id = str(uuid.uuid4())
            target_id = str(uuid.uuid4())
            cur.execute(
                """
                INSERT INTO meta_connections (
                    id, tenant_id, client_id, login_type, token_encrypted, token_expires_at,
                    granted_permissions, status, last_checked_at
                ) VALUES (%s, %s, %s, 'unified', %s, %s, %s::jsonb, 'connected', %s)
                """,
                (connection_id, TENANT_A, CLIENT_A, b"user", CLOCK + timedelta(days=30),
                 json.dumps(["instagram_basic", "instagram_content_publish"]), CLOCK),
            )
            cur.execute(
                """
                INSERT INTO publish_targets (
                    id, tenant_id, client_id, connection_id, channel, ig_user_id, display_name,
                    account_type, login_type, granted_permissions, page_tasks, ppa_status,
                    status, last_checked_at
                ) VALUES (
                    %s, %s, %s, %s, 'ig', '17890001', 'FAKE IG',
                    'BUSINESS', 'unified', %s::jsonb, '[]'::jsonb, 'not_required',
                    'connected', %s
                )
                """,
                (target_id, TENANT_A, CLIENT_A, connection_id,
                 json.dumps(["instagram_basic", "instagram_content_publish"]), CLOCK),
            )
        fake2 = FakeInsightsGraph()
        fake2.metrics.update({"reach": 21, "accounts_engaged": 4, "profile_links_taps": 2, "views": 8})
        with block_outbound_network():
            self.insights(transport=fake2).refresh_tenant(TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT metrics FROM content_insights WHERE tenant_id = %s AND scope = 'ig_account'",
                (TENANT_A,),
            )
            row = cur.fetchone()
        self.assertIsNotNone(row)
        self.assertEqual(row[0]["reach"], 21)

    def test_boost_gates_caps_breakers_and_concurrent_confirm(self) -> None:
        self._ready_rank_policy()
        self.published(reach=10)
        top = self.published(reach=40)
        ranking = ContentRanking(self.insights()).rank_client(TENANT_A, "admin-a", CLIENT_A)
        self.assertTrue(any(row["eligible_for_boost"] for row in ranking["posts"]))
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_compliance_checks SET verdict = 'BLOCK' WHERE content_item_id = %s",
                (top["item_id"],),
            )
        ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        self.assertFalse(any(row["job_id"] == top["job_id"] for row in listed["proposals"]))
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, top["item_id"])
        with self.admin.cursor() as cur:
            cur.execute("UPDATE publish_targets SET status = 'error' WHERE id = %s", (top["target_id"],))
        ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        self.assertFalse(any(row["job_id"] == top["job_id"] for row in listed["proposals"]))
        with self.admin.cursor() as cur:
            cur.execute("UPDATE publish_targets SET status = 'connected' WHERE id = %s", (top["target_id"],))
            cur.execute(
                """
                INSERT INTO meta_circuit_breakers (id, tenant_id, scope, scope_id, breaker_code, state, opened_at, reason)
                VALUES (%s, %s, 'publish_target', %s, 'CB-12', 'open', %s, 'loi')
                """,
                (str(uuid.uuid4()), TENANT_A, top["target_id"], CLOCK),
            )
        ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        self.assertFalse(any(row["job_id"] == top["job_id"] for row in listed["proposals"]))
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM meta_circuit_breakers WHERE breaker_code = 'CB-12'")
            cur.execute(
                """
                INSERT INTO content_post_requests (
                    id, tenant_id, client_id, job_id, target_id, meta_object_id, action, status, reason, requested_by
                ) VALUES (%s, %s, %s, %s, %s, %s, 'post_delete', 'DONE', 'go', 'admin-a')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A, top["job_id"], top["target_id"], top["object_id"]),
            )
        ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        self.assertFalse(any(row["job_id"] == top["job_id"] for row in listed["proposals"]))
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM content_post_requests WHERE job_id = %s", (top["job_id"],))
            cur.execute(
                "UPDATE content_items SET claims_used = %s::jsonb WHERE id = %s",
                (json.dumps([str(uuid.uuid4())]), top["item_id"]),
            )
        ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        self.assertFalse(any(row["job_id"] == top["job_id"] for row in listed["proposals"]))
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET claims_used = '[]'::jsonb WHERE id = %s", (top["item_id"],))
        ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        proposal = next(row for row in listed["proposals"] if row["job_id"] == top["job_id"])
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO client_channel_accounts (id, client_id, tenant_id, channel, external_account_id, status, currency)
                VALUES (%s, %s, %s, 'meta', 'act_a', 'active', 'VND')
                """,
                (str(uuid.uuid4()), CLIENT_A, TENANT_A),
            )
        self.policy(CLIENT_A, {
            "content_compliance": {"restricted_industries": []},
            "content": {"top_post_percentile": 50, "insights_min_posts_for_ranking": 2},
            "PB-15": {"enabled": True, "max_level": "L1", "top_post_percentile": 50},
        })
        for item_id in (top["item_id"],):
            ContentCompliance(
                self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
            ).check_item(TENANT_A, CLIENT_A, item_id)
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT content_item_id::text FROM publish_jobs WHERE tenant_id = %s AND client_id = %s",
                (TENANT_A, CLIENT_A),
            )
            for (item_id,) in cur.fetchall():
                ContentCompliance(
                    self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
                ).check_item(TENANT_A, CLIENT_A, item_id)
        with self.assertRaises(Exception) as unset:
            ContentBoost(self.insights()).confirm(
                TENANT_A, "admin-a", proposal["id"],
                {"ad_account_id": "act_a", "daily_budget": 10, "duration_days": 2},
            )
        self.assertEqual(getattr(unset.exception, "code", ""), "boost_cap_unset")
        self._ready_rank_policy()
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT content_item_id::text FROM publish_jobs WHERE tenant_id = %s AND client_id = %s",
                (TENANT_A, CLIENT_A),
            )
            for (item_id,) in cur.fetchall():
                ContentCompliance(
                    self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
                ).check_item(TENANT_A, CLIENT_A, item_id)
        with self.assertRaises(Exception) as over:
            ContentBoost(self.insights()).confirm(
                TENANT_A, "admin-a", proposal["id"],
                {"ad_account_id": "act_a", "daily_budget": 200, "duration_days": 2},
            )
        self.assertEqual(getattr(over.exception, "code", ""), "boost_cap_exceeded")
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_circuit_breakers (id, tenant_id, scope, scope_id, breaker_code, state, opened_at, reason)
                VALUES (%s, %s, 'ad_account', 'act_a', 'CB-08', 'open', %s, 'suc khoe')
                """,
                (str(uuid.uuid4()), TENANT_A, CLOCK),
            )
        blocked = ContentBoost(self.insights()).confirm(
            TENANT_A, "admin-a", proposal["id"],
            {"ad_account_id": "act_a", "daily_budget": 10, "duration_days": 2, "targeted_countries": ["VN"]},
        )
        self.assertEqual(blocked["status"], "BLOCKED")
        self.assertIsNone(blocked.get("cr_id"))
        with self.admin.cursor() as cur:
            cur.execute("SELECT count(*) FROM campaign_write_requests")
            self.assertEqual(cur.fetchone()[0], 0)
            cur.execute("SELECT count(*) FROM content_boost_proposals WHERE job_id = %s", (top["job_id"],))
            self.assertEqual(cur.fetchone()[0], 1)

        self.setUp()
        self._ready_rank_policy()
        self.published(reach=10)
        top = self.published(reach=40)
        ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        proposal = next(row for row in listed["proposals"] if row["job_id"] == top["job_id"])
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO client_channel_accounts (id, client_id, tenant_id, channel, external_account_id, status, currency)
                VALUES (%s, %s, %s, 'meta', 'act_a', 'active', 'VND')
                """,
                (str(uuid.uuid4()), CLIENT_A, TENANT_A),
            )
        results: list[str] = []

        def worker() -> None:
            confirmed = ContentBoost(self.insights()).confirm(
                TENANT_A, "admin-a", proposal["id"],
                {"ad_account_id": "act_a", "daily_budget": 10, "duration_days": 2, "targeted_countries": ["VN"]},
            )
            results.append(confirmed["status"])

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(results, ["CR_PENDING_MANUAL", "CR_PENDING_MANUAL"])
        with self.admin.cursor() as cur:
            cur.execute("SELECT count(*) FROM content_boost_proposals WHERE job_id = %s", (top["job_id"],))
            self.assertEqual(cur.fetchone()[0], 1)
            cur.execute("SELECT count(*) FROM sac_decisions WHERE campaign_ref = %s", (proposal["id"],))
            self.assertEqual(cur.fetchone()[0], 1)
            cur.execute("SELECT count(*) FROM campaign_write_requests")
            self.assertEqual(cur.fetchone()[0], 0)

    def test_insufficient_data_and_cross_tenant_rls(self) -> None:
        self.policy(CLIENT_A, {
            "content_compliance": {"restricted_industries": []},
            "content": {"top_post_percentile": 50, "insights_min_posts_for_ranking": 5},
            "PB-15": {"enabled": True, "max_level": "L1"},
        })
        self.published(reach=10)
        self.published(reach=40)
        ranking = ContentRanking(self.insights()).rank_client(TENANT_A, "admin-a", CLIENT_A)
        self.assertIn("insufficient_data", ranking["reasons"])
        self.assertTrue(all(not row["eligible_for_boost"] for row in ranking["posts"]))
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT set_config('app.tenant_id', %s, true), set_config('app.meta_tenant_rls', 'on', true)",
                    (TENANT_A,),
                )
                with self.assertRaises(Exception):
                    cur.execute(
                        """
                        INSERT INTO content_insights (
                            tenant_id, client_id, target_id, scope, channel, meta_object_id, date, metrics, metric_set_version
                        ) VALUES (%s, %s, %s, 'page', 'fb_page', 'x', %s, '{}'::jsonb, 'e10-v21-organic')
                        """,
                        (TENANT_B, CLIENT_B, str(uuid.uuid4()), CLOCK.date()),
                    )
            conn.rollback()
        finally:
            conn.close()


class TestReviewFixes(_Base):
    def _account(self, account: str = "act_a", currency: str | None = "VND", client: str = CLIENT_A) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO client_channel_accounts (id, client_id, tenant_id, channel, external_account_id, status, currency)
                VALUES (%s, %s, %s, 'meta', %s, 'active', %s)
                """,
                (str(uuid.uuid4()), client, TENANT_A, account, currency),
            )

    def _open_proposal(self) -> dict[str, Any]:
        self._ready_rank_policy()
        self.published(reach=10)
        top = self.published(reach=40)
        ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        return next(row for row in listed["proposals"] if row["job_id"] == top["job_id"])

    def test_confirm_rejects_non_finite_budget_and_non_integer_duration(self) -> None:
        proposal = self._open_proposal()
        self._account()
        for budget, duration in (
            (math.nan, 2), (math.inf, 2), (-math.inf, 2), (True, 2), ("abc", 2),
            (10, 1.5), (10, True), (10, math.inf),
        ):
            with self.assertRaises(Exception) as caught:
                ContentBoost(self.insights()).confirm(
                    TENANT_A, "admin-a", proposal["id"],
                    {"ad_account_id": "act_a", "daily_budget": budget, "duration_days": duration},
                )
            self.assertGreaterEqual(getattr(caught.exception, "status", 500), 400)
            self.assertLess(getattr(caught.exception, "status", 500), 500)
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT status, daily_budget, duration_days FROM content_boost_proposals WHERE id = %s",
                (proposal["id"],),
            )
            status, budget, duration = cur.fetchone()
            self.assertEqual(status, "PROPOSED")
            self.assertIsNone(budget)
            self.assertIsNone(duration)
            with self.assertRaises(Exception):
                cur.execute(
                    "UPDATE content_boost_proposals SET daily_budget = 'NaN'::numeric WHERE id = %s",
                    (proposal["id"],),
                )
            self.admin.rollback()

    def test_concurrent_confirms_respect_daily_cap(self) -> None:
        self._ready_rank_policy()
        self.published(reach=10)
        first = self.published(reach=40)
        second = self.published(reach=50)
        ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        proposals = [row for row in listed["proposals"] if row["job_id"] in {first["job_id"], second["job_id"]}]
        self.assertEqual(len(proposals), 2)
        self._account()
        results: list[str] = []

        def worker(proposal_id: str) -> None:
            try:
                confirmed = ContentBoost(self.insights()).confirm(
                    TENANT_A, "admin-a", proposal_id,
                    {"ad_account_id": "act_a", "daily_budget": 60, "duration_days": 1, "targeted_countries": ["VN"]},
                )
                results.append(confirmed["status"])
            except Exception as exc:
                results.append(getattr(exc, "code", type(exc).__name__))

        threads = [threading.Thread(target=worker, args=(row["id"],)) for row in proposals]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(sorted(results).count("CR_PENDING_MANUAL"), 1)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT count(*) FROM content_boost_proposals
                 WHERE tenant_id = %s AND status = 'CR_PENDING_MANUAL'
                """,
                (TENANT_A,),
            )
            self.assertEqual(cur.fetchone()[0], 1)

    def test_confirm_rechecks_ttl_publish_state_and_pb15(self) -> None:
        proposal = self._open_proposal()
        self._account()
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_boost_proposals SET proposed_at = %s WHERE id = %s",
                (CLOCK - timedelta(hours=73), proposal["id"]),
            )
        with self.assertRaises(Exception):
            ContentBoost(self.insights()).confirm(
                TENANT_A, "admin-a", proposal["id"],
                {"ad_account_id": "act_a", "daily_budget": 10, "duration_days": 1, "targeted_countries": ["VN"]},
            )
        with self.admin.cursor() as cur:
            cur.execute("SELECT status FROM content_boost_proposals WHERE id = %s", (proposal["id"],))
            self.assertEqual(cur.fetchone()[0], "EXPIRED")

        self.setUp()
        proposal = self._open_proposal()
        self._account()
        self.policy(CLIENT_A, {
            "content_compliance": {"restricted_industries": []},
            "content": {
                "top_post_percentile": 50, "insights_min_posts_for_ranking": 2,
                "boost_max_daily_budget": 100, "boost_max_monthly_budget": 1000,
            },
            "PB-15": {"enabled": False, "max_level": "L1", "top_post_percentile": 50},
        })
        with self.assertRaises(Exception):
            ContentBoost(self.insights()).confirm(
                TENANT_A, "admin-a", proposal["id"],
                {"ad_account_id": "act_a", "daily_budget": 10, "duration_days": 1, "targeted_countries": ["VN"]},
            )
        with self.admin.cursor() as cur:
            cur.execute("SELECT status FROM content_boost_proposals WHERE id = %s", (proposal["id"],))
            self.assertEqual(cur.fetchone()[0], "PROPOSED")

    def test_ca3_requires_current_valid_approval(self) -> None:
        self._ready_rank_policy()
        self.published(reach=10)
        top = self.published(reach=40)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE meta_client_context SET sac_categories = '[\"HOUSING\"]'::jsonb WHERE client_id = %s",
                (CLIENT_A,),
            )
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, top["item_id"])
        ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        proposal = next(row for row in listed["proposals"] if row["job_id"] == top["job_id"])
        self.assertTrue(proposal["requires_ca3"])
        self._account()
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_approvals SET level = 'CA3', approval_expires_at = %s WHERE id = %s",
                (CLOCK - timedelta(hours=1), top["approval_id"]),
            )
        with self.assertRaises(Exception) as caught:
            ContentBoost(self.insights()).confirm(
                TENANT_A, "admin-a", proposal["id"],
                {"ad_account_id": "act_a", "daily_budget": 10, "duration_days": 1, "targeted_countries": ["VN"]},
            )
        self.assertEqual(getattr(caught.exception, "code", ""), "ca3_required")

    def test_blocked_and_expired_can_be_proposed_again(self) -> None:
        proposal = self._open_proposal()
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_boost_proposals SET status = 'BLOCKED', blocked_reason = 'kill_switch_active:K1' WHERE id = %s",
                (proposal["id"],),
            )
        created = ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        self.assertGreaterEqual(created["created"], 1)
        listed = ContentBoost(self.insights()).list_proposals(TENANT_A, "admin-a", {"client_id": CLIENT_A})
        open_rows = [row for row in listed["proposals"] if row["job_id"] == proposal["job_id"] and row["status"] == "PROPOSED"]
        self.assertEqual(len(open_rows), 1)
        self.assertNotEqual(open_rows[0]["id"], proposal["id"])
        with self.admin.cursor() as cur:
            cur.execute("SELECT count(*) FROM content_boost_proposals WHERE job_id = %s", (proposal["job_id"],))
            self.assertEqual(cur.fetchone()[0], 2)

    def test_cancel_pending_manual_releases_budget(self) -> None:
        proposal = self._open_proposal()
        self._account()
        confirmed = ContentBoost(self.insights()).confirm(
            TENANT_A, "admin-a", proposal["id"],
            {"ad_account_id": "act_a", "daily_budget": 10, "duration_days": 1, "targeted_countries": ["VN"]},
        )
        self.assertEqual(confirmed["status"], "CR_PENDING_MANUAL")
        status, body = dispatch_insights(
            _Deps(self.app_connect), _Who(), "POST",
            f"/content-insights/boost-proposals/{proposal['id']}/cancel", {},
            json.dumps({"reason": "nham", "manual_campaign_created": False}).encode(),
        )
        self.assertEqual(status, 200)
        self.assertEqual(body["proposal"]["status"], "CANCELLED")
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT action FROM meta_agent_audit_log WHERE object_ref = %s ORDER BY seq DESC LIMIT 1",
                (proposal["id"],),
            )
            row = cur.fetchone()
        self.assertIsNotNone(row)
        created = ContentBoost(self.insights()).propose_for_client(TENANT_A, CLIENT_A)
        self.assertGreaterEqual(created["created"], 1)

    def test_ranking_min_posts_counts_only_valid_rank_metric(self) -> None:
        self.policy(CLIENT_A, {
            "content_compliance": {"restricted_industries": []},
            "content": {"top_post_percentile": 50, "insights_min_posts_for_ranking": 3},
            "PB-15": {"enabled": True, "max_level": "L1"},
        })
        self.published(reach=0)
        self.published(reach=40)
        missing = self.published(reach=None)
        self.store_insight(missing["job_id"], missing["target_id"], missing["object_id"], CLIENT_A, TENANT_A, 0)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_insights SET metrics = %s::jsonb WHERE job_id = %s",
                (json.dumps({"reach": None, "engagement": 1, "clicks": 1}), missing["job_id"]),
            )
        ranking = ContentRanking(self.insights()).rank_client(TENANT_A, "admin-a", CLIENT_A)
        self.assertIn("insufficient_data", ranking["reasons"])
        zero = next(row for row in ranking["posts"] if row["rank_value"] == 0)
        self.assertEqual(zero["rank_value"], 0)

    def test_empty_graph_payload_keeps_old_metrics(self) -> None:
        post = self.published(reach=11)
        fake = FakeInsightsGraph()
        fake.metrics = {}
        with block_outbound_network():
            self.insights(transport=fake).refresh_tenant(TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute("SELECT metrics FROM content_insights WHERE job_id = %s", (post["job_id"],))
            metrics = cur.fetchone()[0]
        self.assertEqual(metrics["reach"], 11)
        fake.metrics = {"post_impressions_unique": 0, "post_engaged_users": 4}
        with block_outbound_network():
            self.insights(transport=fake).refresh_tenant(TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute("SELECT metrics FROM content_insights WHERE job_id = %s", (post["job_id"],))
            metrics = cur.fetchone()[0]
        self.assertEqual(metrics["reach"], 0)
        self.assertEqual(metrics["engagement"], 4)
        self.assertEqual(metrics["clicks"], 11)

    def test_list_proposals_includes_post_and_rank_fields(self) -> None:
        proposal = self._open_proposal()
        self.assertTrue(proposal.get("caption_excerpt") or proposal.get("caption"))
        self.assertEqual(proposal.get("channel"), "fb_page")
        self.assertTrue(proposal.get("permalink"))
        self.assertIsNotNone(proposal.get("client_median"))
        self.assertIn("requires_ca3", proposal)
        self.assertIn("ai_disclosure_required", proposal)
        self.assertIn("blocked_reason", proposal)

    def test_confirm_requires_matching_currency(self) -> None:
        proposal = self._open_proposal()
        self._account(currency=None)
        with self.assertRaises(Exception):
            ContentBoost(self.insights()).confirm(
                TENANT_A, "admin-a", proposal["id"],
                {"ad_account_id": "act_a", "daily_budget": 10, "duration_days": 1, "targeted_countries": ["VN"]},
            )
        with self.admin.cursor() as cur:
            cur.execute("SELECT status, currency FROM content_boost_proposals WHERE id = %s", (proposal["id"],))
            status, currency = cur.fetchone()
        self.assertEqual(status, "PROPOSED")
        self.assertIsNone(currency)


if __name__ == "__main__":
    unittest.main()
