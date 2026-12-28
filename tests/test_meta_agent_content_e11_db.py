"""Content Agent E11 on Postgres. Throwaway DB only: name contains test, port is not 5432/5433.

Application queries use a NOSUPERUSER NOBYPASSRLS role. Graph, clock and token decrypt are fakes.
"""
from __future__ import annotations

import json
import logging
import os
import subprocess
import threading
import unittest
import uuid
from datetime import timedelta
from pathlib import Path
from typing import Any
from unittest import mock
from urllib.parse import urlparse

from ptt_meta.content_approval import ContentApproval, template_hash
from ptt_meta.content_ca1_auto import Ca1AutoError, ContentCa1Auto
from ptt_meta.content_ca1_auto_api import dispatch_ca1_auto
from ptt_meta.content_compliance import ContentCompliance
from ptt_meta.content_post_requests import ContentPostRequests
from ptt_meta.content_publish import ContentPublish, PublishError
from ptt_meta.content_publish_queue import PublishQueue
from tests.meta_agent_net_guard import block_outbound_network
from tests.test_meta_agent_content_e4_db import FakeDistortion, FakeLanding, FakeOcr
from tests.test_meta_agent_content_e8 import FakePublishGraph
from tests.test_meta_agent_content_e9_db import FakeE9Graph
from tests.test_meta_agent_content_e8_db import (
    CLIENT_A,
    CLIENT_A2,
    CLIENT_B,
    CLOCK,
    PAGE_PERMS,
    TENANT_A,
    TENANT_B,
    _decrypt,
    _media,
)
from tests.test_meta_agent_gd3_d3_db import _connect, _run

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2026-12-31-meta-agent-content-e11-ca1-auto.sql"
DOWN = ROOT / "docs" / "specs" / "2026-12-31-meta-agent-content-e11-ca1-auto.down.sql"
E10_UP = ROOT / "docs" / "specs" / "2026-12-30-meta-agent-content-e10-insights-boost.sql"
E9_UP = ROOT / "docs" / "specs" / "2026-12-29-meta-agent-content-e9-safety-takedown.sql"
E8_UP = ROOT / "docs" / "specs" / "2026-12-28-meta-agent-content-e8-publish-queue.sql"
E7_UP = ROOT / "docs" / "specs" / "2026-12-27-meta-agent-content-e7-channels.sql"
E6_UP = ROOT / "docs" / "specs" / "2026-12-26-meta-agent-content-e6-approval.sql"
E5_UP = ROOT / "docs" / "specs" / "2026-12-25-meta-agent-content-e5-assets.sql"
E4_UP = ROOT / "docs" / "specs" / "2026-12-24-meta-agent-content-e4-compliance.sql"
E3_UP = ROOT / "docs" / "specs" / "2026-12-23-meta-agent-content-e3-generation.sql"
URL_ENV = "PTT_META_CONTENT_E11_TEST_DATABASE_URL"
APP = "content_e11_rls_app"
PSQL = os.environ.get("PSQL", "/opt/homebrew/opt/postgresql@17/bin/psql")
PLAINTEXT = "fake-e11-db-token-value"
FLAGS = {
    "PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_KILL_K6_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED": "0",
    "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED": "1",
    "PTT_META_AGENT_AUDIT_LOG_ENABLED": "1",
    "PTT_META_GRAPH_VERSION": "v21.0",
    "PTT_TOKEN_VAULT_KEY": "e11-test-vault-key-not-production",
    "PTT_META_AGENT_PREFLIGHT_ENABLED": "0",
    "PTT_META_AGENT_KILL_SWITCH_ENABLED": "0",
}
TABLES = (
    "content_kill_actions", "content_post_requests", "publish_jobs", "publish_attempts",
    "publish_targets", "meta_connections", "content_items", "content_variants", "content_calendar",
    "content_assets", "asset_provenance", "content_compliance_checks", "content_approvals",
    "content_approval_events", "content_crisis_events", "content_template_approvals",
    "content_auto_approvals", "content_trust_scores", "client_delegations", "business_calendars",
    "business_holidays", "brand_kits", "kb_sources", "kb_claims", "clients", "tenants", "meta_policies",
    "notification_outbox", "tenant_role_assignments", "tenant_role_templates", "meta_client_context",
    "meta_client_preflight_config", "meta_preflight_dictionaries", "portal_client_users",
    "meta_agent_audit_log", "asset_reviews", "meta_kill_switches", "meta_circuit_breakers",
    "content_insights", "content_boost_proposals", "sac_decisions", "content_pillars",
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
    def __init__(self, connect, transport=None, environ=None):
        self.connect = connect
        self.environ = FLAGS if environ is None else environ
        self.clock = lambda: CLOCK
        self.content_publish_transport = transport
        self.content_publish_decrypt = _decrypt
        self.content_publish_media_url = _media


def setUpModule() -> None:
    url = _require_safe_url()
    admin = _connect(url)
    try:
        for path in (E3_UP, E4_UP, E5_UP, E6_UP, E7_UP, E8_UP, E9_UP, E10_UP, UP):
            _run(admin, path)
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
            cur.execute("GRANT EXECUTE ON FUNCTION ptt_meta_k0_active() TO {0}".format(APP))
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

    def approval(self, flags=None) -> ContentApproval:
        checker = ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(), landing=FakeLanding(),
        )
        return ContentApproval(self.app_connect, clock=lambda: CLOCK, compliance=checker, environ=flags or FLAGS)

    def publish(self, transport=None, flags=None) -> ContentPublish:
        return ContentPublish(
            self.app_connect, clock=lambda: CLOCK, environ=flags or FLAGS,
            decrypt=_decrypt, media_url=_media, transport=transport,
        )

    def auto(self, transport=None) -> ContentCa1Auto:
        return ContentCa1Auto(
            self.app_connect, clock=lambda: CLOCK, environ=FLAGS,
            decrypt=_decrypt, media_url=_media, transport=transport,
        )

    def setUp(self) -> None:
        _run(self.admin, UP)
        with self.admin.cursor() as cur:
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
                "content_template_approvals", "content_auto_approvals", "content_trust_scores",
                "content_approvals", "content_compliance_checks", "asset_provenance", "content_assets",
                "content_variants", "content_items", "content_calendar", "content_pillars",
                "tenant_role_assignments", "meta_client_context", "meta_client_preflight_config",
                "meta_preflight_dictionaries", "meta_policies", "notification_outbox",
                "meta_kill_switches", "meta_circuit_breakers", "content_insights",
                "content_boost_proposals", "sac_decisions",
            ):
                cur.execute(
                    "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = %s",
                    (table,),
                )
                if cur.fetchone():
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

    def policy(self, *, client: str = CLIENT_A, tenant: str = TENANT_A, auto: bool = True,
               thresholds: bool = True, extra: dict[str, Any] | None = None) -> None:
        document: dict[str, Any] = {
            "content_compliance": {"restricted_industries": []},
            "content_approval": {"ca1_auto_approve": auto},
        }
        if thresholds:
            document["content_approval"].update({
                "ca1_trust": {"min_shadow_posts": 2, "window_days": 30, "min_agreement_rate": 0.5},
                "ca1_auto_max_reject_rate": 0.5,
                "ca1_dedup": {"window_days": 14, "method": "text_shingle_jaccard", "max_similarity": 0.8},
            })
        if extra:
            document.update(extra)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE meta_policies SET active = false WHERE tenant_id = %s AND scope = 'client' AND scope_id = %s",
                (tenant, client),
            )
            cur.execute(
                """
                INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active)
                VALUES (%s, %s, 'client', %s, 2, %s::jsonb, true)
                """,
                (str(uuid.uuid4()), tenant, client, json.dumps(document)),
            )
            if thresholds:
                cur.execute(
                    """
                    INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active)
                    VALUES (%s, %s, 'platform', %s, 1, %s::jsonb, true)
                    """,
                    (str(uuid.uuid4()), tenant, tenant, json.dumps({
                        "content_approval": {
                            "ca1_trust": {"min_shadow_posts": 2, "window_days": 30, "min_agreement_rate": 0.5},
                            "ca1_auto_max_reject_rate": 0.5,
                            "ca1_dedup": {"max_similarity": 0.8},
                        }
                    })),
                )

    def template(self, *, client: str = CLIENT_A, tenant: str = TENANT_A) -> str:
        template_id = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_items (
                    id, tenant_id, client_id, format, channel, caption, status,
                    created_by, is_template, claims_used
                ) VALUES (%s, %s, %s, 'post', 'fb_page', 'Mẫu bài giới thiệu.', 'draft', 'creator-a', true, '[]'::jsonb)
                """,
                (template_id, tenant, client),
            )
            digest = template_hash({
                "caption": "Mẫu bài giới thiệu.", "script": None, "hashtags": None, "cta": None,
                "claims_used": [], "format": "post", "channel": "fb_page",
            })
            cur.execute(
                """
                INSERT INTO content_template_approvals
                    (tenant_id, client_id, template_id, content_hash, approved_by)
                VALUES (%s, %s, %s, %s, 'approver-a')
                """,
                (tenant, client, template_id, digest),
            )
        return template_id

    def item(self, *, client: str = CLIENT_A, tenant: str = TENANT_A, caption: str = "Bài giới thiệu.",
             template_id: str | None = None, sac: list[str] | None = None, claims: list[Any] | None = None,
             check: bool = True) -> str:
        item_id = str(uuid.uuid4())
        calendar = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            if sac is not None:
                cur.execute(
                    "UPDATE meta_client_context SET sac_categories = %s::jsonb WHERE client_id = %s::uuid",
                    (json.dumps(sac), client),
                )
            cur.execute(
                """
                INSERT INTO content_calendar (id, tenant_id, client_id, channel, planned_at, status)
                VALUES (%s, %s, %s, 'fb_page', %s, 'planned')
                """,
                (calendar, tenant, client, CLOCK + timedelta(hours=2)),
            )
            cur.execute(
                """
                INSERT INTO content_items (
                    id, tenant_id, client_id, calendar_id, format, channel, caption, status,
                    created_by, is_template, claims_used, template_id
                ) VALUES (%s, %s, %s, %s, 'post', 'fb_page', %s, 'draft', 'creator-a', false, %s::jsonb, %s)
                """,
                (item_id, tenant, client, calendar, caption, json.dumps(claims or []), template_id),
            )
        if check:
            ContentCompliance(
                self.app_connect, ocr=FakeOcr(caption), distortion=FakeDistortion(), landing=FakeLanding(),
            ).check_item(tenant, client, item_id)
        return item_id

    def seed_trust(self, template_id: str, *, client: str = CLIENT_A, tenant: str = TENANT_A,
                   outcomes: list[str] | None = None, enabled: bool = True) -> None:
        outcomes = outcomes or ["approved_verbatim", "approved_verbatim"]
        with self.admin.cursor() as cur:
            for outcome in outcomes:
                shadow_item = str(uuid.uuid4())
                approval_id = str(uuid.uuid4())
                cur.execute(
                    """
                    INSERT INTO content_items (
                        id, tenant_id, client_id, format, channel, caption, status,
                        created_by, is_template, claims_used, template_id
                    ) VALUES (%s, %s, %s, 'post', 'fb_page', 'Bài shadow.', 'draft', 'creator-a', false, '[]'::jsonb, %s)
                    """,
                    (shadow_item, tenant, client, template_id),
                )
                cur.execute(
                    """
                    INSERT INTO content_approvals (
                        id, tenant_id, client_id, content_item_id, level, state, fingerprint, submitted_by
                    ) VALUES (%s, %s, %s, %s, 'CA1', 'APPROVED', 'fp', 'editor-a')
                    """,
                    (approval_id, tenant, client, shadow_item),
                )
                cur.execute(
                    """
                    INSERT INTO content_auto_approvals (
                        tenant_id, content_item_id, checks, ruleset_version, client_id, approval_id,
                        mode, would_auto, human_outcome, decided_at
                    ) VALUES (%s, %s, '{}'::jsonb, 'e6', %s, %s, 'shadow', false, %s, %s)
                    """,
                    (tenant, shadow_item, client, approval_id, outcome, CLOCK),
                )
            cur.execute(
                "DELETE FROM content_trust_scores WHERE tenant_id = %s AND client_id = %s AND template_id = %s",
                (tenant, client, template_id),
            )
            cur.execute(
                """
                INSERT INTO content_trust_scores (
                    tenant_id, client_id, template_id, shadow_posts, agreement_rate, reject_rate, enabled
                ) VALUES (%s, %s, %s, %s, 1, 0, %s)
                """,
                (tenant, client, template_id, len(outcomes), enabled),
            )

    def eligible(self, **kwargs: Any) -> tuple[str, str]:
        self.policy()
        template_id = self.template()
        self.seed_trust(template_id)
        item_id = self.item(template_id=template_id, **kwargs)
        return item_id, template_id

    def latest(self, item_id: str) -> dict[str, Any]:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT id::text, state, approver_role, approver_id, level
                  FROM content_approvals WHERE content_item_id = %s ORDER BY created_at DESC LIMIT 1
                """,
                (item_id,),
            )
            row = cur.fetchone()
        return {"id": row[0], "state": row[1], "approver_role": row[2], "approver_id": row[3], "level": row[4]}

    def auto_rows(self, item_id: str) -> list[tuple[Any, ...]]:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT mode, decision, checks, trust_score, nearest_content_id, similarity, ruleset_version
                  FROM content_auto_approvals WHERE content_item_id = %s ORDER BY decided_at
                """,
                (item_id,),
            )
            return list(cur.fetchall())

    def target(self, *, client: str = CLIENT_A, tenant: str = TENANT_A, channel: str = "fb_page") -> str:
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
                    %s, %s, %s, %s, %s, %s, 'FAKE', 'PAGE', 'fb_login_business', %s::jsonb,
                    '["CREATE_CONTENT", "MANAGE", "MODERATE"]'::jsonb, 'completed', %s, 'connected', %s
                )
                """,
                (
                    target_id, tenant, client, connection_id, channel,
                    str(100000 + (uuid.uuid4().int % 800000)), json.dumps(PAGE_PERMS), b"page", CLOCK,
                ),
            )
        return target_id

    def publish_auto(self, item_id: str) -> tuple[dict[str, Any], FakeE9Graph, str]:
        target_id = self.target()
        job = self.publish().enqueue(TENANT_A, "admin-a", {
            "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
        })
        fake = FakeE9Graph()
        with block_outbound_network():
            PublishQueue(self.publish(transport=fake), transport=fake).process_tenant(TENANT_A)
        stored = self.publish().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        if stored.get("meta_object_id"):
            fake.created.setdefault(stored["meta_object_id"], {})["is_published"] = True
            later = CLOCK + timedelta(hours=2, seconds=12)
            service = ContentPublish(
                self.app_connect, clock=lambda: later, environ=FLAGS,
                decrypt=_decrypt, media_url=_media, transport=fake,
            )
            with block_outbound_network():
                PublishQueue(service, transport=fake).process_tenant(TENANT_A)
            stored = service.get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        return stored, fake, target_id

    def _trust_id(self, template_id: str) -> str:
        with self.admin.cursor() as cur:
            cur.execute("SELECT id::text FROM content_trust_scores WHERE template_id = %s", (template_id,))
            return cur.fetchone()[0]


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
                SELECT c.relname, a.attname
                  FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
                 WHERE c.relname IN ('content_auto_approvals', 'content_trust_scores', 'content_post_requests')
                   AND a.attnum > 0 AND NOT a.attisdropped
                 ORDER BY 1, 2
                """
            )
            columns = cur.fetchall()
            cur.execute(
                """
                SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid)
                  FROM pg_constraint
                 WHERE conname IN (
                    'content_auto_approvals_mode_check',
                    'content_post_requests_decider_differs',
                    'content_auto_approvals_auto_once'
                 )
                 ORDER BY 1, 2
                """
            )
            checks = cur.fetchall()
            cur.execute(
                """
                SELECT role_code, caps FROM tenant_role_templates
                 WHERE role_code IN ('admin_tenant', 'approver', 'editor', 'account_manager')
                 ORDER BY 1
                """
            )
            caps = cur.fetchall()
            cur.execute(
                """
                SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
                 WHERE relname IN ('content_auto_approvals', 'content_trust_scores', 'content_post_requests')
                 ORDER BY 1
                """
            )
            rls = cur.fetchall()
            cur.execute(
                """
                SELECT tablename, policyname, qual, with_check
                  FROM pg_policies
                 WHERE tablename IN ('content_auto_approvals', 'content_trust_scores', 'content_post_requests')
                 ORDER BY 1, 2
                """
            )
            policies = cur.fetchall()
            cur.execute(
                """
                SELECT event_object_table, trigger_name, action_timing, event_manipulation
                  FROM information_schema.triggers
                 WHERE event_object_table IN ('content_auto_approvals', 'content_trust_scores', 'content_post_requests')
                 ORDER BY 1, 2, 4
                """
            )
            triggers = cur.fetchall()
            cur.execute(
                """
                SELECT tablename, indexname, indexdef
                  FROM pg_indexes
                 WHERE tablename IN ('content_auto_approvals', 'content_trust_scores', 'content_post_requests')
                 ORDER BY 1, 2
                """
            )
            indexes = cur.fetchall()
        return columns, checks, caps, rls, policies, triggers, indexes

    def _cycle(self, user: str) -> None:
        for single in (False, True):
            up = self._psql(user, UP, single)
            self.assertEqual(up.returncode, 0, up.stderr)
            up = self._psql(user, UP, single)
            self.assertEqual(up.returncode, 0, up.stderr)
        before = self._schema()
        for single in (False, True):
            down = self._psql(user, DOWN, single)
            self.assertEqual(down.returncode, 0, down.stderr)
        down = self._psql(user, DOWN)
        self.assertEqual(down.returncode, 0, down.stderr)
        up = self._psql(user, UP)
        self.assertEqual(up.returncode, 0, up.stderr)
        self.assertEqual(self._schema(), before)

    def test_up_twice_down_twice_up(self) -> None:
        self._cycle("postgres")
        with self.admin.cursor() as cur:
            cur.execute("SELECT caps FROM tenant_role_templates WHERE role_code = 'editor'")
            caps = cur.fetchone()[0]
        self.assertIn("content_ca1_auto:view", caps)
        self.assertIn("content_ca1_auto:manage", caps)
        self.assertIn("content_ca1_auto:quick_takedown", caps)

    def test_owner_role_migration_roundtrip(self) -> None:
        owner = "content_e11_owner"
        with self.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (owner,))
            if cur.fetchone():
                cur.execute(f"REASSIGN OWNED BY {owner} TO postgres")
                cur.execute(f"DROP OWNED BY {owner}")
                cur.execute(f"DROP ROLE {owner}")
            cur.execute(f"CREATE ROLE {owner} LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT CREATE, USAGE ON SCHEMA public TO {owner}")
            for table in (
                "content_auto_approvals", "content_trust_scores", "content_post_requests",
                "schema_migrations", "tenant_role_templates",
            ):
                cur.execute(f"ALTER TABLE {table} OWNER TO {owner}")
            cur.execute(f"GRANT ALL ON schema_migrations TO {owner}")
        try:
            self._cycle(owner)
        finally:
            with self.admin.cursor() as cur:
                cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (owner,))
                if cur.fetchone() is not None:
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

    def test_down_refuses_while_auto_rows_remain(self) -> None:
        item_id, _ = self.eligible()
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        refused = self._psql("postgres", DOWN)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("content-e11", refused.stderr)


class TestAutoApproval(_Base):
    def test_default_and_flag_off_do_not_auto_approve(self) -> None:
        item_id, _ = self.eligible()
        off = dict(FLAGS)
        off["PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED"] = "0"
        cycle = self.approval(off).submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        self.assertEqual(cycle["state"], "PENDING_INTERNAL")
        self.assertFalse(any(row[0] == "auto" for row in self.auto_rows(item_id)))

    def test_tenant_not_enabled_does_not_auto_approve(self) -> None:
        self.policy(auto=False)
        template_id = self.template()
        self.seed_trust(template_id)
        item_id = self.item(template_id=template_id)
        cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        self.assertEqual(cycle["state"], "PENDING_INTERNAL")

    def test_null_thresholds_send_to_editor(self) -> None:
        self.policy(thresholds=False)
        template_id = self.template()
        self.seed_trust(template_id)
        item_id = self.item(template_id=template_id)
        cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        self.assertEqual(cycle["state"], "PENDING_INTERNAL")
        rows = [row for row in self.auto_rows(item_id) if row[1] == "not_auto"]
        self.assertTrue(rows)

    def test_each_missing_condition_sends_to_editor(self) -> None:
        self.policy()
        bare = self.item()
        self.assertEqual(self.approval().submit(TENANT_A, CLIENT_A, "editor-a", bare)["state"], "PENDING_INTERNAL")

        template_id = self.template()
        self.seed_trust(template_id, outcomes=["rejected", "rejected"])
        low = self.item(template_id=template_id, caption="Bài trust thấp.")
        self.assertEqual(self.approval().submit(TENANT_A, CLIENT_A, "editor-a", low)["state"], "PENDING_INTERNAL")

        self.seed_trust(template_id)
        similar_caption = "Bài giới thiệu sản phẩm mới hôm nay cho khách."
        published = self.item(template_id=template_id, caption=similar_caption)
        cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", published)
        target_id = self.target()
        with self.admin.cursor() as cur:
            cur.execute("SELECT fingerprint FROM content_approvals WHERE id = %s", (cycle["id"],))
            fingerprint = cur.fetchone()[0]
            cur.execute(
                """
                INSERT INTO publish_jobs (
                    id, tenant_id, client_id, content_item_id, approval_id, approval_fingerprint,
                    target_id, channel, planned_at, mode, state, idempotency_key
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, 'fb_page', %s, 'meta_scheduled', 'PUBLISHED', %s)
                """,
                (
                    str(uuid.uuid4()), TENANT_A, CLIENT_A, published, cycle["id"], fingerprint,
                    target_id, CLOCK, f"e11-{published}",
                ),
            )
        twin = self.item(template_id=template_id, caption=similar_caption)
        self.assertEqual(self.approval().submit(TENANT_A, CLIENT_A, "editor-a", twin)["state"], "PENDING_INTERNAL")

        self.policy()
        missing_template = self.template()
        missing = self.item(template_id=missing_template, caption="Bài thiếu trust.")
        self.assertEqual(self.approval().submit(TENANT_A, CLIENT_A, "editor-a", missing)["state"], "PENDING_INTERNAL")

        priced, _ = self.eligible(caption="Ưu đãi mở bán.")
        priced_cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", priced)
        self.assertNotEqual(priced_cycle["state"], "APPROVED")
        self.assertFalse(any(row[0] == "auto" for row in self.auto_rows(priced)))

        person, _ = self.eligible(caption="Bài có người thật.")
        asset_id = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_assets (
                    id, tenant_id, content_item_id, aspect_ratio, mime, bytes, storage_ref, origin,
                    client_id, selected, content_sha256
                ) VALUES (%s, %s, %s, '1:1', 'image/jpeg', 1200, %s, 'real', %s, true, %s)
                """,
                (asset_id, TENANT_A, person, f"local/{asset_id}", CLIENT_A, f"e11-{asset_id}"),
            )
            cur.execute(
                """
                INSERT INTO asset_provenance (tenant_id, asset_id, params, talent_release)
                VALUES (%s, %s, %s::jsonb, 'đã xác nhận')
                """,
                (TENANT_A, asset_id, json.dumps({"has_real_person": True})),
            )
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài có người thật."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, person)
        person_cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", person)
        self.assertNotEqual(person_cycle["state"], "APPROVED")
        self.assertFalse(any(row[0] == "auto" for row in self.auto_rows(person)))

    def test_auto_eval_sql_error_keeps_pending_internal(self) -> None:
        item_id, _ = self.eligible()
        with self.admin.cursor() as cur:
            cur.execute(
                """
                CREATE OR REPLACE FUNCTION e11_fail_auto_eval() RETURNS trigger AS $$
                BEGIN
                  IF NEW.decision IS NOT NULL THEN
                    RAISE EXCEPTION 'e11 forced auto eval failure';
                  END IF;
                  RETURN NEW;
                END;
                $$ LANGUAGE plpgsql
                """
            )
            cur.execute("DROP TRIGGER IF EXISTS e11_fail_auto_eval ON content_auto_approvals")
            cur.execute(
                """
                CREATE TRIGGER e11_fail_auto_eval
                  BEFORE INSERT ON content_auto_approvals
                  FOR EACH ROW EXECUTE FUNCTION e11_fail_auto_eval()
                """
            )
        try:
            with self.assertLogs("ptt_meta.content_ca1_auto", level="ERROR") as captured:
                cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
            self.assertEqual(cycle["state"], "PENDING_INTERNAL")
            self.assertFalse(any(row[1] in {"approved", "not_auto"} for row in self.auto_rows(item_id)))
            self.assertTrue(any(row[0] == "shadow" for row in self.auto_rows(item_id)))
            joined = "\n".join(captured.output)
            self.assertNotIn(PLAINTEXT, joined)
            self.assertNotIn("e11-test-vault-key-not-production", joined)
        finally:
            with self.admin.cursor() as cur:
                cur.execute("DROP TRIGGER IF EXISTS e11_fail_auto_eval ON content_auto_approvals")
                cur.execute("DROP FUNCTION IF EXISTS e11_fail_auto_eval()")

    def test_sac_crisis_and_higher_levels_do_not_auto(self) -> None:
        item_id, _ = self.eligible(sac=["HOUSING"])
        try:
            sac_cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
            self.assertNotEqual(sac_cycle["state"], "APPROVED")
        except Exception:
            self.assertNotEqual(self.latest(item_id)["state"] if self._has_cycle(item_id) else "NONE", "APPROVED")
        clean, _ = self.eligible()
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_crisis_events (id, tenant_id, client_id, action, reason, actor_id)
                VALUES (%s, %s, %s, 'enable', 'test', 'admin-a')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
        try:
            crisis_cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", clean)
            self.assertNotEqual(crisis_cycle["state"], "APPROVED")
        except Exception as exc:
            self.assertNotEqual(getattr(exc, "code", ""), "")

    def test_eligible_post_is_system_approved_once(self) -> None:
        item_id, _ = self.eligible()
        cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        self.assertEqual(cycle["state"], "APPROVED")
        stored = self.latest(item_id)
        self.assertEqual(stored["approver_role"], "system_ca1_auto")
        self.assertEqual(stored["approver_id"], "system:ca1_auto")
        auto = [row for row in self.auto_rows(item_id) if row[0] == "auto"]
        self.assertEqual(len(auto), 1)
        self.assertEqual(auto[0][1], "approved")
        checks = auto[0][2] if isinstance(auto[0][2], dict) else json.loads(auto[0][2])
        for key in (
            "compliance_and_template", "no_price_claim", "no_real_person_or_photoreal",
            "no_sac_or_restricted", "trust_score", "dedup",
        ):
            self.assertIn(key, checks)
        with self.assertRaises(Exception):
            self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        self.assertEqual(self.latest(item_id)["state"], "APPROVED")
        self.assertEqual(len([row for row in self.auto_rows(item_id) if row[0] == "auto"]), 1)

        other, _ = self.eligible(caption="Bài song song.")
        errors: list[BaseException] = []

        def run() -> None:
            try:
                self.approval().submit(TENANT_A, CLIENT_A, "editor-a", other)
            except Exception as exc:  # one concurrent submit may lose the open-cycle race
                errors.append(exc)

        threads = [threading.Thread(target=run) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(8)
        self.assertEqual(len([row for row in self.auto_rows(other) if row[0] == "auto"]), 1)

    def test_draft_similarity_does_not_block_and_shadow_still_compares_drafts(self) -> None:
        item_id, template_id = self.eligible(caption="Bài giới thiệu sản phẩm mới hôm nay cho khách.")
        self.item(template_id=template_id, caption="Bài giới thiệu sản phẩm mới hôm nay cho khách.", check=False)
        cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        self.assertEqual(cycle["state"], "APPROVED")
        shadow = [row for row in self.auto_rows(item_id) if row[0] == "shadow"]
        self.assertTrue(shadow)

    def test_looser_client_threshold_is_not_applied(self) -> None:
        self.policy()
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active)
                VALUES (%s, %s, 'tenant', %s, 3, %s::jsonb, true)
                """,
                (str(uuid.uuid4()), TENANT_A, TENANT_A, json.dumps({
                    "content_approval": {
                        "ca1_auto_approve": True,
                        "ca1_trust": {"min_shadow_posts": 1, "window_days": 30, "min_agreement_rate": 0.1},
                        "ca1_auto_max_reject_rate": 0.9,
                        "ca1_dedup": {"max_similarity": 0.99},
                    }
                })),
            )
        template_id = self.template()
        self.seed_trust(template_id, outcomes=["approved_verbatim"])
        item_id = self.item(template_id=template_id)
        cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        self.assertEqual(cycle["state"], "PENDING_INTERNAL")

    def test_trust_drop_disables_type_and_editor_can_reenable(self) -> None:
        item_id, template_id = self.eligible()
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_auto_approvals SET human_outcome = 'rejected' WHERE client_id = %s AND mode = 'shadow'",
                (CLIENT_A,),
            )
        self.auto().refresh_trust(TENANT_A, CLIENT_A, template_id=template_id)
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT enabled, disabled_reason FROM content_trust_scores WHERE template_id = %s",
                (template_id,),
            )
            enabled, reason = cur.fetchone()
            cur.execute("SELECT count(*) FROM notification_outbox WHERE tenant_id = %s", (TENANT_A,))
            notices = cur.fetchone()[0]
        self.assertFalse(enabled)
        self.assertTrue(reason)
        self.assertGreaterEqual(notices, 1)
        with self.assertRaises(Exception):
            self.auto().reenable(TENANT_A, "approver-a", self._trust_id(template_id), "bật lại")
        self.auto().reenable(TENANT_A, "editor-a", self._trust_id(template_id), "đã xem lại")
        with self.admin.cursor() as cur:
            cur.execute("SELECT enabled FROM content_trust_scores WHERE template_id = %s", (template_id,))
            self.assertTrue(cur.fetchone()[0])

    def _has_cycle(self, item_id: str) -> bool:
        with self.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM content_approvals WHERE content_item_id = %s", (item_id,))
            return cur.fetchone() is not None

    def _trust_id(self, template_id: str) -> str:
        with self.admin.cursor() as cur:
            cur.execute("SELECT id::text FROM content_trust_scores WHERE template_id = %s", (template_id,))
            return cur.fetchone()[0]


class TestRecheckCancelTakedown(_Base):
    def test_recheck_blocks_changed_auto_post_and_editor_can_cancel(self) -> None:
        item_id, _ = self.eligible()
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        target_id = self.target()
        job = self.publish().enqueue(TENANT_A, "admin-a", {
            "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
        })
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Nội dung đã đổi.' WHERE id = %s", (item_id,))
        with self.assertRaises(PublishError):
            conn = self.app_connect()
            try:
                with conn.cursor() as cur:
                    self.publish().recheck(conn, cur, TENANT_A, CLIENT_A, item_id, None, target_id)
            finally:
                conn.close()
        cancelled = self.auto().cancel_job(TENANT_A, "editor-a", job["id"], reason="huỷ")
        self.assertEqual(cancelled["state"], "CANCELLED")

        held, _ = self.eligible(caption="Bài K6.")
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", held)
        target_id = self.target()
        queued = self.publish().enqueue(TENANT_A, "admin-a", {
            "client_id": CLIENT_A, "content_item_id": held, "target_id": target_id,
        })
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_kill_switches (id, tenant_id, level, scope_id, active, reason, actor, activated_at)
                VALUES (%s, %s, 'K6', %s, true, 'k6', 'admin-a', %s)
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A, CLOCK),
            )
        fake = FakeE9Graph()
        with block_outbound_network():
            PublishQueue(self.publish(transport=fake), transport=fake).process_tenant(TENANT_A)
        stored = self.publish().get_job(TENANT_A, "admin-a", queued["id"], client_id=CLIENT_A)
        self.assertNotEqual(stored["state"], "PUBLISHED")
        self.assertFalse(any(call["method"] == "DELETE" for call in fake.calls))

    def test_quick_takedown_roles_reason_and_once(self) -> None:
        item_id, template_id = self.eligible()
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        stored, fake, _target = self.publish_auto(item_id)
        self.assertEqual(stored["state"], "PUBLISHED")
        self.assertFalse(any(call["method"] == "DELETE" for call in fake.calls))
        with self.assertRaises(Exception) as missing:
            self.auto().quick_takedown(TENANT_A, "approver-a", stored["id"], "")
        self.assertEqual(getattr(missing.exception, "status", 400), 400)
        done = self.auto().quick_takedown(TENANT_A, "approver-a", stored["id"], "gỡ nhanh", transport=fake)
        self.assertIn(done["status"], {"DONE", "MANUAL_REQUIRED"})
        again = self.auto().quick_takedown(TENANT_A, "admin-a", stored["id"], "gỡ lần hai", transport=fake)
        self.assertEqual(again["id"], done["id"])

        other, _ = self.eligible(caption="Bài editor gỡ.")
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", other)
        other_job, _fake, _ = self.publish_auto(other)
        editor = self.auto().quick_takedown(TENANT_A, "editor-a", other_job["id"], "gỡ giúp")
        self.assertEqual(editor["status"], "PENDING_APPROVAL")
        still = self.publish().get_job(TENANT_A, "admin-a", other_job["id"], client_id=CLIENT_A)
        self.assertEqual(still["state"], "PUBLISHED")
        am_job_item, _ = self.eligible(caption="Bài AM gỡ.")
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", am_job_item)
        am_job, am_fake, _ = self.publish_auto(am_job_item)
        am = self.auto().quick_takedown(TENANT_A, "am-a", am_job["id"], "gỡ giúp")
        self.assertEqual(am["status"], "PENDING_APPROVAL")
        self.assertEqual(self.publish().get_job(TENANT_A, "admin-a", am_job["id"], client_id=CLIENT_A)["state"], "PUBLISHED")
        self.assertFalse(any(call["method"] == "DELETE" for call in am_fake.calls))

        ig_item, _ = self.eligible(caption="Bài IG.")
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", ig_item)
        ig_job, ig_fake, ig_target = self.publish_auto(ig_item)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE publish_jobs SET channel = 'ig' WHERE id = %s", (ig_job["id"],))
        ig = self.auto().quick_takedown(TENANT_A, "approver-a", ig_job["id"], "gỡ IG", transport=ig_fake)
        self.assertEqual(ig["status"], "MANUAL_REQUIRED")
        self.assertFalse(any(call["method"] == "DELETE" for call in ig_fake.calls))
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT enabled, disabled_reason FROM content_trust_scores WHERE template_id = %s",
                (template_id,),
            )
            enabled, reason = cur.fetchone()
            cur.execute(
                "SELECT count(*) FROM content_post_requests WHERE job_id = %s AND quick_takedown",
                (stored["id"],),
            )
            self.assertEqual(cur.fetchone()[0], 1)
        self.assertFalse(enabled)
        self.assertEqual(reason, "quick_takedown")
        dumped = json.dumps(done)
        self.assertNotIn(PLAINTEXT, dumped)
        self.assertNotIn("token_encrypted", dumped)

    def _posts(self, fake: FakeE9Graph) -> ContentPostRequests:
        return ContentPostRequests(self.publish(transport=fake), transport=fake)

    def _trust(self, template_id: str) -> tuple[bool, str | None]:
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT enabled, disabled_reason FROM content_trust_scores WHERE template_id = %s",
                (template_id,),
            )
            enabled, reason = cur.fetchone()
        return bool(enabled), reason

    def _outbox_count(self, prefix: str) -> int:
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT count(*) FROM notification_outbox WHERE dedupe_key LIKE %s",
                (prefix + "%",),
            )
            return int(cur.fetchone()[0])

    def _audit_count(self, action: str) -> int:
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT count(*) FROM meta_agent_audit_log WHERE action = %s",
                (action,),
            )
            return int(cur.fetchone()[0])

    def test_editor_quick_takedown_execute_disables_trust_once(self) -> None:
        item_id, template_id = self.eligible()
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        stored, fake, _target = self.publish_auto(item_id)
        self.assertEqual(stored["state"], "PUBLISHED")
        pending = self.auto().quick_takedown(TENANT_A, "editor-a", stored["id"], "gỡ khẩn")
        self.assertEqual(pending["status"], "PENDING_APPROVAL")
        posts = self._posts(fake)
        posts.decide(TENANT_A, "approver-a", pending["id"], approve=True)
        done = posts.execute(TENANT_A, "approver-a", pending["id"])
        self.assertEqual(done["status"], "DONE")
        self.assertTrue(any(call["method"] == "DELETE" for call in fake.calls))
        enabled, reason = self._trust(template_id)
        self.assertFalse(enabled)
        self.assertEqual(reason, "quick_takedown")
        notices = self._outbox_count("content-ca1-auto:trust:")
        audits = self._audit_count("content_ca1_auto.quick_takedown")
        with self.assertRaises(PublishError) as again:
            posts.execute(TENANT_A, "approver-a", pending["id"])
        self.assertEqual(again.exception.code, "not_approved")
        self.assertEqual(self._outbox_count("content-ca1-auto:trust:"), notices)
        self.assertEqual(self._audit_count("content_ca1_auto.quick_takedown"), audits)
        enabled, reason = self._trust(template_id)
        self.assertFalse(enabled)
        self.assertEqual(reason, "quick_takedown")

        recovered_item, recovered_template = self.eligible(caption="Bài gỡ lại.")
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", recovered_item)
        recovered_job, recovered_fake, _ = self.publish_auto(recovered_item)
        recovered = self.auto().quick_takedown(TENANT_A, "am-a", recovered_job["id"], "gỡ lại")
        recovered_posts = self._posts(recovered_fake)
        recovered_posts.decide(TENANT_A, "approver-a", recovered["id"], approve=True)
        recovered_fake.raise_on_delete = ConnectionResetError("reset")
        recovered_fake.get_fail_after_delete = (
            403, {"error": {"code": 200, "message": "Permissions error: does not exist or missing"}},
        )
        unknown = recovered_posts.execute(TENANT_A, "approver-a", recovered["id"])
        self.assertEqual(unknown["status"], "FAILED")
        self.assertEqual(unknown["result_code"], "delete_unknown")
        self.assertTrue(self._trust(recovered_template)[0])
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_post_requests SET status = 'APPROVED', result_code = NULL WHERE id = %s",
                (recovered["id"],),
            )
        recovered_fake.get_fail_after_delete = None
        recovered_done = recovered_posts.execute(TENANT_A, "approver-a", recovered["id"])
        self.assertEqual(recovered_done["status"], "DONE")
        enabled, reason = self._trust(recovered_template)
        self.assertFalse(enabled)
        self.assertEqual(reason, "quick_takedown")

        worker_item, worker_template = self.eligible(caption="Bài worker gỡ.")
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", worker_item)
        worker_job, worker_fake, _ = self.publish_auto(worker_item)
        worker_req = self.auto().quick_takedown(TENANT_A, "editor-a", worker_job["id"], "gỡ worker")
        self._posts(worker_fake).decide(TENANT_A, "approver-a", worker_req["id"], approve=True)
        with block_outbound_network():
            PublishQueue(self.publish(transport=worker_fake), transport=worker_fake).process_tenant(TENANT_A)
        enabled, reason = self._trust(worker_template)
        self.assertFalse(enabled)
        self.assertEqual(reason, "quick_takedown")

        r3_item, r3_template = self.eligible(caption="Bài R3 thường.")
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", r3_item)
        r3_job, r3_fake, _ = self.publish_auto(r3_item)
        r3_posts = self._posts(r3_fake)
        r3 = r3_posts.create(TENANT_A, "editor-a", {
            "job_id": r3_job["id"], "action": "post_delete", "reason": "go bai",
        })
        r3_posts.decide(TENANT_A, "approver-a", r3["id"], approve=True)
        r3_done = r3_posts.execute(TENANT_A, "approver-a", r3["id"])
        self.assertEqual(r3_done["status"], "DONE")
        self.assertTrue(self._trust(r3_template)[0])
        self.auto().reenable(TENANT_A, "editor-a", self._trust_id(template_id), "đã xem lại")
        self.assertTrue(self._trust(template_id)[0])

    def _hold_queued(self, item_id: str) -> tuple[dict[str, Any], str]:
        target_id = self.target()
        job = self.publish().enqueue(TENANT_A, "admin-a", {
            "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
        })
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE publish_jobs
                   SET state = 'ON_HOLD', hold_reason = 'held_for_recheck', resume_state = 'QUEUED'
                 WHERE id = %s
                """,
                (job["id"],),
            )
        return job, target_id

    def _assert_retry_blocked(self, job_id: str) -> None:
        with self.assertRaises(PublishError):
            self.publish().retry(TENANT_A, "admin-a", job_id)
        stored = self.publish().get_job(TENANT_A, "admin-a", job_id, client_id=CLIENT_A)
        self.assertNotEqual(stored["state"], "PUBLISHED")
        self.assertNotEqual(stored["state"], "QUEUED")

    def test_auto_recheck_crisis_returns_to_editor_and_blocks_retry(self) -> None:
        item_id, _ = self.eligible()
        cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        self.assertEqual(cycle["state"], "APPROVED")
        job, _target = self._hold_queued(item_id)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_crisis_events (id, tenant_id, client_id, action, reason, actor_id)
                VALUES (%s, %s, %s, 'enable', 'khung hoang', 'admin-a')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
        with self.assertRaises(PublishError) as blocked:
            self.publish().retry(TENANT_A, "admin-a", job["id"])
        self.assertEqual(blocked.exception.code, "crisis_mode_active")
        self.assertEqual(self.latest(item_id)["state"], "PENDING_INTERNAL")
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_crisis_events (id, tenant_id, client_id, action, reason, actor_id)
                VALUES (%s, %s, %s, 'reopen', 'het khung hoang', 'admin-a')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
        self._assert_retry_blocked(job["id"])
        fake = FakeE9Graph()
        with block_outbound_network():
            PublishQueue(self.publish(transport=fake), transport=fake).process_tenant(TENANT_A)
        stored = self.publish().get_job(TENANT_A, "admin-a", job["id"], client_id=CLIENT_A)
        self.assertNotEqual(stored["state"], "PUBLISHED")
        self.assertEqual(self.latest(item_id)["state"], "PENDING_INTERNAL")

        self.policy(auto=False)
        human = self.item(caption="Bài người duyệt.")
        human_cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", human)
        self.approval().decide(
            TENANT_A, CLIENT_A, "editor-a", human_cycle["id"],
            decision="approved", cycle_id=human_cycle["id"], fingerprint=human_cycle["fingerprint"],
        )
        human_job, _ = self._hold_queued(human)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_crisis_events (id, tenant_id, client_id, action, reason, actor_id)
                VALUES (%s, %s, %s, 'enable', 'khung hoang nguoi', 'admin-a')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
        with self.assertRaises(PublishError) as human_blocked:
            self.publish().retry(TENANT_A, "admin-a", human_job["id"])
        self.assertEqual(human_blocked.exception.code, "crisis_mode_active")
        self.assertEqual(self.latest(human)["state"], "APPROVED")
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_crisis_events (id, tenant_id, client_id, action, reason, actor_id)
                VALUES (%s, %s, %s, 'reopen', 'het khung hoang nguoi', 'admin-a')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
        retried = self.publish().retry(TENANT_A, "admin-a", human_job["id"])
        self.assertEqual(retried["state"], "QUEUED")
        self.assertEqual(self.latest(human)["state"], "APPROVED")

    def test_auto_recheck_edited_content_invalidates_and_blocks_retry(self) -> None:
        item_id, _ = self.eligible()
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        job, _target = self._hold_queued(item_id)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Nội dung đã đổi.' WHERE id = %s", (item_id,))
        with self.assertRaises(PublishError) as blocked:
            self.publish().retry(TENANT_A, "admin-a", job["id"])
        self.assertEqual(blocked.exception.code, "fingerprint_mismatch")
        latest = self.latest(item_id)
        self.assertEqual(latest["state"], "DRAFT")
        self._assert_retry_blocked(job["id"])
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Nội dung đã đổi."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        resubmitted = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        self.assertIn(resubmitted["state"], {"PENDING_INTERNAL", "APPROVED"})
        self.assertNotEqual(resubmitted["id"], "")

        self.policy(auto=False)
        human = self.item(caption="Bài người sửa.")
        human_cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", human)
        self.approval().decide(
            TENANT_A, CLIENT_A, "editor-a", human_cycle["id"],
            decision="approved", cycle_id=human_cycle["id"], fingerprint=human_cycle["fingerprint"],
        )
        human_job, _ = self._hold_queued(human)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Người đã sửa.' WHERE id = %s", (human,))
        with self.assertRaises(PublishError) as human_blocked:
            self.publish().retry(TENANT_A, "admin-a", human_job["id"])
        self.assertEqual(human_blocked.exception.code, "fingerprint_mismatch")
        self.assertEqual(self.latest(human)["state"], "APPROVED")

    def test_auto_recheck_expired_compliance_returns_to_editor(self) -> None:
        item_id, _ = self.eligible()
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        job, _target = self._hold_queued(item_id)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_compliance_checks SET verdict = 'BLOCK' WHERE content_item_id = %s",
                (item_id,),
            )
        with self.assertRaises(PublishError) as blocked:
            self.publish().retry(TENANT_A, "admin-a", job["id"])
        self.assertEqual(blocked.exception.code, "compliance_not_pass")
        self.assertEqual(self.latest(item_id)["state"], "PENDING_INTERNAL")
        self._assert_retry_blocked(job["id"])

        self.policy(auto=False)
        human = self.item(caption="Bài người hết hạn.")
        human_cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", human)
        self.approval().decide(
            TENANT_A, CLIENT_A, "editor-a", human_cycle["id"],
            decision="approved", cycle_id=human_cycle["id"], fingerprint=human_cycle["fingerprint"],
        )
        human_job, _ = self._hold_queued(human)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_compliance_checks SET verdict = 'BLOCK' WHERE content_item_id = %s",
                (human,),
            )
        with self.assertRaises(PublishError) as human_blocked:
            self.publish().retry(TENANT_A, "admin-a", human_job["id"])
        self.assertEqual(human_blocked.exception.code, "compliance_not_pass")
        self.assertEqual(self.latest(human)["state"], "APPROVED")

    def _edit_resubmit_editor(self, item_id: str, template_id: str, caption: str) -> dict[str, Any]:
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = %s WHERE id = %s", (caption, item_id))
        ContentCompliance(
            self.app_connect, ocr=FakeOcr(caption), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_trust_scores SET enabled = false, disabled_reason = 'manual' WHERE template_id = %s",
                (template_id,),
            )
        cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        self.assertEqual(cycle["state"], "PENDING_INTERNAL")
        return self.approval().decide(
            TENANT_A, CLIENT_A, "editor-a", cycle["id"],
            decision="approved", cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )

    def test_editor_reapproval_is_not_treated_as_auto(self) -> None:
        item_id, template_id = self.eligible()
        first = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        self.assertEqual(first["state"], "APPROVED")
        job, _target = self._hold_queued(item_id)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Nội dung editor duyệt lại.' WHERE id = %s", (item_id,))
        with self.assertRaises(PublishError):
            self.publish().retry(TENANT_A, "admin-a", job["id"])
        approved = self._edit_resubmit_editor(item_id, template_id, "Nội dung editor duyệt lại.")
        self.assertEqual(approved["state"], "APPROVED")
        stored = self.latest(item_id)
        self.assertEqual(stored["approver_id"], "editor-a")
        self.assertNotEqual(stored["approver_role"], "system_ca1_auto")

        fresh, _ = self._hold_queued(item_id)
        retried = self.publish().retry(TENANT_A, "admin-a", fresh["id"])
        self.assertEqual(retried["state"], "QUEUED")
        self.assertEqual(self.latest(item_id)["state"], "APPROVED")

        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_crisis_events (id, tenant_id, client_id, action, reason, actor_id)
                VALUES (%s, %s, %s, 'enable', 'khung hoang editor', 'admin-a')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
            cur.execute(
                "UPDATE publish_jobs SET state = 'ON_HOLD', hold_reason = 'held_for_recheck', resume_state = 'QUEUED' WHERE id = %s",
                (fresh["id"],),
            )
        with self.assertRaises(PublishError) as crisis:
            self.publish().retry(TENANT_A, "admin-a", fresh["id"])
        self.assertEqual(crisis.exception.code, "crisis_mode_active")
        self.assertEqual(self.latest(item_id)["state"], "APPROVED")
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_crisis_events (id, tenant_id, client_id, action, reason, actor_id)
                VALUES (%s, %s, %s, 'reopen', 'het khung hoang editor', 'admin-a')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
        after_crisis = self.publish().retry(TENANT_A, "admin-a", fresh["id"])
        self.assertEqual(after_crisis["state"], "QUEUED")

        off = dict(FLAGS)
        off["PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED"] = "0"
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE publish_jobs SET state = 'ON_HOLD', hold_reason = 'held_for_recheck', resume_state = 'QUEUED' WHERE id = %s",
                (fresh["id"],),
            )
        flag_off = self.publish(flags=off).retry(TENANT_A, "admin-a", fresh["id"])
        self.assertEqual(flag_off["state"], "QUEUED")
        self.assertEqual(self.latest(item_id)["state"], "APPROVED")

    def test_reapproved_post_retry_of_old_job_publishes_once(self) -> None:
        item_id, _template_id = self.eligible()
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        target_id = self.target()
        old = self.publish().enqueue(TENANT_A, "admin-a", {
            "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
        })
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE publish_jobs SET state = 'ON_HOLD', hold_reason = 'held_for_recheck', resume_state = 'QUEUED' WHERE id = %s",
                (old["id"],),
            )
            cur.execute("UPDATE content_items SET caption = 'Nội dung job mới.' WHERE id = %s", (item_id,))
        with self.assertRaises(PublishError):
            self.publish().retry(TENANT_A, "admin-a", old["id"])
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Nội dung job mới."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        resubmitted = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        if resubmitted["state"] == "PENDING_INTERNAL":
            resubmitted = self.approval().decide(
                TENANT_A, CLIENT_A, "editor-a", resubmitted["id"],
                decision="approved", cycle_id=resubmitted["id"], fingerprint=resubmitted["fingerprint"],
            )
        self.assertEqual(resubmitted["state"], "APPROVED")
        new = self.publish().enqueue(TENANT_A, "admin-a", {
            "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
        })
        try:
            self.publish().retry(TENANT_A, "admin-a", old["id"])
        except PublishError:
            pass
        fake = FakeE9Graph()
        with block_outbound_network():
            PublishQueue(self.publish(transport=fake), transport=fake).process_tenant(TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT count(*) FROM publish_jobs
                 WHERE content_item_id = %s AND target_id = %s
                   AND state IN ('PUBLISHED', 'META_SCHEDULED', 'CONTAINER_CREATED')
                """,
                (item_id, target_id),
            )
            published = int(cur.fetchone()[0])
            cur.execute(
                """
                SELECT count(*) FROM publish_jobs
                 WHERE content_item_id = %s AND target_id = %s
                   AND state IN ('QUEUED', 'ON_HOLD')
                """,
                (item_id, target_id),
            )
            live = int(cur.fetchone()[0])
        self.assertEqual(published, 1)
        self.assertEqual(live, 0)
        self.assertNotEqual(new["id"], "")

    def test_parallel_enqueue_same_target_creates_one_job(self) -> None:
        self.policy(auto=False)
        item_id = self.item(caption="Bài enqueue song song.")
        cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        self.approval().decide(
            TENANT_A, CLIENT_A, "editor-a", cycle["id"],
            decision="approved", cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        target_id = self.target()
        other_target = self.target()
        old = self.publish().enqueue(TENANT_A, "admin-a", {
            "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
        })
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE publish_jobs SET state = 'ON_HOLD', hold_reason = 'held_for_recheck', resume_state = 'QUEUED' WHERE id = %s",
                (old["id"],),
            )
            cur.execute("UPDATE content_items SET caption = 'Bài enqueue song song đã sửa.' WHERE id = %s", (item_id,))
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài enqueue song song đã sửa."), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        self.approval().decide(
            TENANT_A, CLIENT_A, "editor-a", cycle["id"],
            decision="approved", cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        results: list[Any] = []

        def run() -> None:
            try:
                results.append(self.publish().enqueue(TENANT_A, "admin-a", {
                    "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
                }))
            except Exception as exc:  # noqa: BLE001
                results.append(exc)

        threads = [threading.Thread(target=run) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        ids = {row["id"] for row in results if isinstance(row, dict)}
        self.assertEqual(len(ids), 1)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT count(*) FROM publish_jobs
                 WHERE content_item_id = %s AND target_id = %s
                   AND state NOT IN ('CANCELLED', 'FAILED', 'PUBLISHED')
                """,
                (item_id, target_id),
            )
            self.assertEqual(int(cur.fetchone()[0]), 1)
        second = self.publish().enqueue(TENANT_A, "admin-a", {
            "client_id": CLIENT_A, "content_item_id": item_id, "target_id": other_target,
        })
        self.assertNotEqual(second["target_id"], target_id)
        fake = FakeE9Graph()
        with block_outbound_network():
            PublishQueue(self.publish(transport=fake), transport=fake).process_tenant(TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT count(*) FROM publish_jobs
                 WHERE content_item_id = %s
                   AND state IN ('PUBLISHED', 'META_SCHEDULED', 'CONTAINER_CREATED')
                """,
                (item_id,),
            )
            self.assertEqual(int(cur.fetchone()[0]), 2)

    def test_auto_post_still_returns_to_editor_on_blocks(self) -> None:
        item_id, _ = self.eligible()
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        job, _ = self._hold_queued(item_id)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_crisis_events (id, tenant_id, client_id, action, reason, actor_id)
                VALUES (%s, %s, %s, 'enable', 'van tu dong', 'admin-a')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
        with self.assertRaises(PublishError):
            self.publish().retry(TENANT_A, "admin-a", job["id"])
        self.assertEqual(self.latest(item_id)["state"], "PENDING_INTERNAL")
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_crisis_events (id, tenant_id, client_id, action, reason, actor_id)
                VALUES (%s, %s, %s, 'reopen', 'het khung hoang tu dong', 'admin-a')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )

        edited, _ = self.eligible(caption="Bài tự duyệt sửa.")
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", edited)
        edited_job, _ = self._hold_queued(edited)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Đã sửa lần nữa.' WHERE id = %s", (edited,))
        with self.assertRaises(PublishError):
            self.publish().retry(TENANT_A, "admin-a", edited_job["id"])
        self.assertEqual(self.latest(edited)["state"], "DRAFT")

        stale, _ = self.eligible(caption="Bài tự duyệt hết hạn.")
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", stale)
        stale_job, _ = self._hold_queued(stale)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_compliance_checks SET verdict = 'BLOCK' WHERE content_item_id = %s",
                (stale,),
            )
        with self.assertRaises(PublishError):
            self.publish().retry(TENANT_A, "admin-a", stale_job["id"])
        self.assertEqual(self.latest(stale)["state"], "PENDING_INTERNAL")

    def _publish_at(self, when, transport=None) -> ContentPublish:
        return ContentPublish(
            self.app_connect, clock=lambda: when, environ=FLAGS,
            decrypt=_decrypt, media_url=_media, transport=transport,
        )

    def _job_row(self, job_id: str) -> dict[str, Any]:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT id::text, state, hold_reason, cancel_reason, target_id::text, approval_fingerprint
                  FROM publish_jobs WHERE id = %s
                """,
                (job_id,),
            )
            row = cur.fetchone()
        return {
            "id": row[0], "state": row[1], "hold_reason": row[2], "cancel_reason": row[3],
            "target_id": row[4], "approval_fingerprint": row[5],
        }

    def _unfinished_count(self, item_id: str, target_id: str) -> int:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT count(*) FROM publish_jobs
                 WHERE content_item_id = %s AND target_id = %s
                   AND state NOT IN ('CANCELLED', 'FAILED', 'PUBLISHED')
                """,
                (item_id, target_id),
            )
            return int(cur.fetchone()[0])

    def _unknown_write_job(self, item_id: str, caption: str, *, human: bool = False) -> tuple[dict[str, Any], str, FakeE9Graph]:
        self.policy(auto=not human, extra={"publishing": {"fb_mode": "internal_publish"}})
        ContentCompliance(
            self.app_connect, ocr=FakeOcr(caption), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        if human:
            cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
            self.approval().decide(
                TENANT_A, CLIENT_A, "editor-a", cycle["id"],
                decision="approved", cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
            )
        else:
            cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
            self.assertEqual(cycle["state"], "APPROVED")
        target_id = self.target()
        job = self.publish().enqueue(TENANT_A, "admin-a", {
            "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
        })
        self.assertEqual(job["mode"], "internal_publish")
        due = CLOCK + timedelta(hours=2)
        fake = FakeE9Graph()
        fake.raise_before_create = TimeoutError("timeout")
        with block_outbound_network():
            PublishQueue(self._publish_at(due, transport=fake), transport=fake).process_tenant(TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE publish_jobs
                   SET state = 'ON_HOLD', hold_reason = 'transport_unknown', resume_state = 'QUEUED',
                       lease_owner = NULL, lease_expires_at = NULL
                 WHERE id = %s
                """,
                (job["id"],),
            )
            cur.execute(
                """
                SELECT outcome, step FROM publish_attempts
                 WHERE job_id = %s AND step = 'fb_publish_now'
                 ORDER BY created_at DESC LIMIT 1
                """,
                (job["id"],),
            )
            attempt = cur.fetchone()
        self.assertIsNotNone(attempt)
        self.assertEqual(attempt[0], "unknown")
        return job, target_id, fake

    def _reapprove_edited(self, item_id: str, caption: str, *, human: bool) -> None:
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = %s WHERE id = %s", (caption, item_id))
        ContentCompliance(
            self.app_connect, ocr=FakeOcr(caption), distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        if human or cycle["state"] == "PENDING_INTERNAL":
            if cycle["state"] != "APPROVED":
                cycle = self.approval().decide(
                    TENANT_A, CLIENT_A, "editor-a", cycle["id"],
                    decision="approved", cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
                )
        self.assertEqual(cycle["state"], "APPROVED")

    def test_enqueue_and_retry_parallel_do_not_deadlock(self) -> None:
        deadlocks: list[str] = []
        captions = (
            "Bài song song mot.", "Bài song song hai.", "Bài song song ba.", "Bài song song bon.",
            "Bài song song nam.", "Bài song song sau.", "Bài song song bay.", "Bài song song tam.",
        )
        for round_no, caption in enumerate(captions):
            same_target = round_no < 4
            item_id, _ = self.eligible(caption=caption)
            self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
            job, target_id = self._hold_queued(item_id)
            other_target = self.target()
            enqueue_target = target_id if same_target else other_target
            barrier = threading.Barrier(2)
            errors: list[BaseException] = []

            def run_retry() -> None:
                try:
                    barrier.wait(timeout=5)
                    self.publish().retry(TENANT_A, "admin-a", job["id"])
                except BaseException as exc:  # noqa: BLE001
                    errors.append(exc)

            def run_enqueue() -> None:
                try:
                    barrier.wait(timeout=5)
                    self.publish().enqueue(TENANT_A, "admin-a", {
                        "client_id": CLIENT_A, "content_item_id": item_id, "target_id": enqueue_target,
                    })
                except BaseException as exc:  # noqa: BLE001
                    errors.append(exc)

            threads = [threading.Thread(target=run_retry), threading.Thread(target=run_enqueue)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()
            for exc in errors:
                text = f"{type(exc).__name__}: {exc}"
                if "deadlock" in text.lower() or getattr(exc, "pgcode", None) == "40P01":
                    deadlocks.append(text)
            self.assertEqual(self._unfinished_count(item_id, target_id), 1)
            if not same_target:
                self.assertEqual(self._unfinished_count(item_id, other_target), 1)
            fake = FakeE9Graph()
            with block_outbound_network():
                PublishQueue(self.publish(transport=fake), transport=fake).process_tenant(TENANT_A)
            with self.admin.cursor() as cur:
                cur.execute(
                    """
                    SELECT target_id::text, count(*) FROM publish_jobs
                     WHERE content_item_id = %s
                       AND state IN ('PUBLISHED', 'META_SCHEDULED', 'CONTAINER_CREATED')
                     GROUP BY target_id
                    """,
                    (item_id,),
                )
                for _target, count in cur.fetchall():
                    self.assertEqual(int(count), 1)
        self.assertEqual(deadlocks, [])

    def test_unknown_write_survives_reapproval_retry_and_enqueue(self) -> None:
        for human, caption in ((False, "Bài tự duyệt gửi Meta chưa rõ."), (True, "Bài người duyệt gửi Meta chưa rõ.")):
            item_id = self.item(caption=caption) if human else self.eligible(caption=caption)[0]
            job, target_id, fake = self._unknown_write_job(item_id, caption, human=human)
            edited = caption + " đã sửa."
            self._reapprove_edited(item_id, edited, human=human)
            try:
                self.publish().retry(TENANT_A, "admin-a", job["id"])
            except PublishError:
                pass
            stored = self._job_row(job["id"])
            self.assertNotEqual(stored["state"], "CANCELLED")
            self.assertNotEqual(stored["cancel_reason"], "approval_superseded")
            try:
                created = self.publish().enqueue(TENANT_A, "admin-a", {
                    "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
                })
            except PublishError:
                created = None
            self.assertEqual(self._unfinished_count(item_id, target_id), 1)
            if created is not None:
                self.assertEqual(created["id"], job["id"])
            if stored["state"] == "ON_HOLD":
                try:
                    self.publish().retry(TENANT_A, "admin-a", job["id"])
                except PublishError:
                    with self.admin.cursor() as cur:
                        cur.execute(
                            """
                            UPDATE publish_jobs
                               SET state = 'QUEUED', hold_reason = NULL, resume_state = NULL,
                                   next_attempt_at = %s
                             WHERE id = %s AND state = 'ON_HOLD'
                            """,
                            (CLOCK, job["id"]),
                        )
            due = CLOCK + timedelta(hours=2)
            with block_outbound_network():
                PublishQueue(self._publish_at(due, transport=fake), transport=fake).process_tenant(TENANT_A)
            recovered = self._job_row(job["id"])
            self.assertEqual(recovered["state"], "ON_HOLD")
            self.assertEqual(recovered["hold_reason"], "unknown_write_needs_review")
            self.assertEqual(self._unfinished_count(item_id, target_id), 1)
            with self.admin.cursor() as cur:
                cur.execute(
                    """
                    SELECT count(*) FROM publish_jobs
                     WHERE content_item_id = %s AND target_id = %s
                       AND state IN ('PUBLISHED', 'META_SCHEDULED', 'CONTAINER_CREATED')
                    """,
                    (item_id, target_id),
                )
                self.assertEqual(int(cur.fetchone()[0]), 0)

    def test_unknown_write_survives_auto_revoke_and_new_enqueue(self) -> None:
        item_id, _ = self.eligible(caption="Bài tự duyệt thu hồi khi chưa rõ.")
        job, target_id, _fake = self._unknown_write_job(item_id, "Bài tự duyệt thu hồi khi chưa rõ.", human=False)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Nội dung mới khi lần gửi chưa rõ.' WHERE id = %s", (item_id,))
        with self.assertRaises(PublishError):
            self.publish().retry(TENANT_A, "admin-a", job["id"])
        stored = self._job_row(job["id"])
        self.assertNotEqual(stored["state"], "CANCELLED")
        self.assertIn(self.latest(item_id)["state"], {"DRAFT", "PENDING_INTERNAL"})
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Nội dung mới khi lần gửi chưa rõ."),
            distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        if cycle["state"] == "PENDING_INTERNAL":
            self.approval().decide(
                TENANT_A, CLIENT_A, "editor-a", cycle["id"],
                decision="approved", cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
            )
        try:
            self.publish().enqueue(TENANT_A, "admin-a", {
                "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
            })
        except PublishError:
            pass
        self.assertEqual(self._unfinished_count(item_id, target_id), 1)
        self.assertNotEqual(self._job_row(job["id"])["state"], "CANCELLED")

        human = self.item(caption="Bài người duyệt enqueue nội dung mới.")
        human_job, human_target, _ = self._unknown_write_job(human, "Bài người duyệt enqueue nội dung mới.", human=True)
        self._reapprove_edited(human, "Bài người duyệt enqueue nội dung mới đã sửa.", human=True)
        try:
            self.publish().enqueue(TENANT_A, "admin-a", {
                "client_id": CLIENT_A, "content_item_id": human, "target_id": human_target,
            })
        except PublishError:
            pass
        self.assertEqual(self._unfinished_count(human, human_target), 1)
        self.assertNotEqual(self._job_row(human_job["id"])["state"], "CANCELLED")

    def _mark_unknown_review(self, job_id: str, hold_reason: str) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE publish_jobs
                   SET state = 'ON_HOLD', hold_reason = %s, resume_state = 'QUEUED',
                       lease_owner = NULL, lease_expires_at = NULL
                 WHERE id = %s
                """,
                (hold_reason, job_id),
            )

    def _cancel_audit(self, job_id: str) -> tuple[int, str | None]:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT count(*), max(after_state->>'state')
                  FROM meta_agent_audit_log
                 WHERE action = 'content_publish.cancel' AND object_ref = %s
                """,
                (job_id,),
            )
            count, state = cur.fetchone()
        return int(count), state

    def _publish_after_enqueue(self, item_id: str, target_id: str, old_job_id: str) -> dict[str, Any]:
        created = self.publish().enqueue(TENANT_A, "admin-a", {
            "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
        })
        self.assertNotEqual(created["id"], old_job_id)
        self.assertEqual(created["state"], "QUEUED")
        fake = FakeE9Graph()
        due = CLOCK + timedelta(hours=2)
        with block_outbound_network():
            PublishQueue(self._publish_at(due, transport=fake), transport=fake).process_tenant(TENANT_A)
        stored = self.publish().get_job(TENANT_A, "admin-a", created["id"], client_id=CLIENT_A)
        self.assertIn(stored["state"], {"PUBLISHED", "META_SCHEDULED", "CONTAINER_CREATED"})
        return stored

    def test_unknown_write_auto_flows_still_block_same_target(self) -> None:
        for human, hold_reason, caption in (
            (False, "transport_unknown", "Bài tự duyệt timeout chưa rõ."),
            (True, "unknown_write_needs_review", "Bài người duyệt cần đối soát."),
        ):
            item_id = self.item(caption=caption) if human else self.eligible(caption=caption)[0]
            job, target_id, _fake = self._unknown_write_job(item_id, caption, human=human)
            self._mark_unknown_review(job["id"], hold_reason)
            try:
                self.publish().retry(TENANT_A, "admin-a", job["id"])
            except PublishError:
                pass
            stored = self._job_row(job["id"])
            self.assertNotEqual(stored["state"], "CANCELLED")
            same = self.publish().enqueue(TENANT_A, "admin-a", {
                "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
            })
            self.assertEqual(same["id"], job["id"])
            self.assertEqual(self._unfinished_count(item_id, target_id), 1)
            self._reapprove_edited(item_id, caption + " đã sửa.", human=human)
            with self.assertRaises(PublishError) as blocked:
                self.publish().enqueue(TENANT_A, "admin-a", {
                    "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
                })
            self.assertEqual((blocked.exception.status, blocked.exception.code), (409, "job_in_flight"))
            self.assertEqual(self._unfinished_count(item_id, target_id), 1)
            self.assertNotEqual(self._job_row(job["id"])["state"], "CANCELLED")

        item_id, _ = self.eligible(caption="Bài tự duyệt thu hồi khi chưa rõ kết quả.")
        job, target_id, _fake = self._unknown_write_job(
            item_id, "Bài tự duyệt thu hồi khi chưa rõ kết quả.", human=False,
        )
        self._mark_unknown_review(job["id"], "unknown_write_needs_review")
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_items SET caption = 'Nội dung mới khi chưa rõ kết quả.' WHERE id = %s",
                (item_id,),
            )
        with self.assertRaises(PublishError):
            self.publish().retry(TENANT_A, "admin-a", job["id"])
        self.assertNotEqual(self._job_row(job["id"])["state"], "CANCELLED")
        with self.assertRaises(PublishError) as blocked:
            self.publish().enqueue(TENANT_A, "admin-a", {
                "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
            })
        self.assertIn(blocked.exception.code, {"job_in_flight", "not_approved"})
        self.assertEqual(blocked.exception.status, 409)
        self.assertEqual(self._unfinished_count(item_id, target_id), 1)
        ContentCompliance(
            self.app_connect, ocr=FakeOcr("Nội dung mới khi chưa rõ kết quả."),
            distortion=FakeDistortion(), landing=FakeLanding(),
        ).check_item(TENANT_A, CLIENT_A, item_id)
        cycle = self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        if cycle["state"] == "PENDING_INTERNAL":
            self.approval().decide(
                TENANT_A, CLIENT_A, "editor-a", cycle["id"],
                decision="approved", cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
            )
        with self.assertRaises(PublishError) as blocked_ready:
            self.publish().enqueue(TENANT_A, "admin-a", {
                "client_id": CLIENT_A, "content_item_id": item_id, "target_id": target_id,
            })
        self.assertEqual((blocked_ready.exception.status, blocked_ready.exception.code), (409, "job_in_flight"))
        self.assertEqual(self._unfinished_count(item_id, target_id), 1)
        self.assertNotEqual(self._job_row(job["id"])["state"], "CANCELLED")

    def test_manual_cancel_unknown_write_reopens_same_target(self) -> None:
        for human, hold_reason, caption in (
            (False, "transport_unknown", "Bài tự duyệt huỷ sau đối soát."),
            (True, "unknown_write_needs_review", "Bài người duyệt huỷ sau đối soát."),
        ):
            item_id = self.item(caption=caption) if human else self.eligible(caption=caption)[0]
            job, target_id, _fake = self._unknown_write_job(item_id, caption, human=human)
            self._mark_unknown_review(job["id"], hold_reason)
            cancelled = self.publish().cancel(
                TENANT_A, "admin-a", job["id"], reason="đã đối soát Meta chưa đăng",
            )
            self.assertEqual(cancelled["state"], "CANCELLED")
            stored = self._job_row(job["id"])
            self.assertEqual(stored["cancel_reason"], "đã đối soát Meta chưa đăng")
            audits, audit_state = self._cancel_audit(job["id"])
            self.assertGreaterEqual(audits, 1)
            self.assertEqual(audit_state, "CANCELLED")
            self._publish_after_enqueue(item_id, target_id, job["id"])

            edited_caption = caption + " bản sửa riêng."
            caption = caption + " lần hai."
            item_id = self.item(caption=caption) if human else self.eligible(caption=caption)[0]
            job, target_id, _fake = self._unknown_write_job(item_id, caption, human=human)
            self._mark_unknown_review(job["id"], hold_reason)
            cancelled = self.publish().cancel(
                TENANT_A, "admin-a", job["id"], reason="đã đối soát Meta chưa đăng",
            )
            self.assertEqual(cancelled["state"], "CANCELLED")
            self._reapprove_edited(item_id, edited_caption, human=human)
            self._publish_after_enqueue(item_id, target_id, job["id"])

        item_id, _ = self.eligible(caption="Bài tự duyệt editor huỷ sau đối soát.")
        job, target_id, _fake = self._unknown_write_job(
            item_id, "Bài tự duyệt editor huỷ sau đối soát.", human=False,
        )
        self._mark_unknown_review(job["id"], "unknown_write_needs_review")
        cancelled = self.auto().cancel_job(
            TENANT_A, "editor-a", job["id"], reason="đã đối soát Meta chưa đăng",
        )
        self.assertEqual(cancelled["state"], "CANCELLED")
        self.assertEqual(self._job_row(job["id"])["cancel_reason"], "đã đối soát Meta chưa đăng")
        audits, audit_state = self._cancel_audit(job["id"])
        self.assertGreaterEqual(audits, 1)
        self.assertEqual(audit_state, "CANCELLED")
        self._publish_after_enqueue(item_id, target_id, job["id"])

    def test_manual_cancel_unknown_write_still_refuses_scope_cap_and_lease(self) -> None:
        item_id = self.item(caption="Bài người duyệt từ chối huỷ sai quyền.")
        job, _target_id, _fake = self._unknown_write_job(
            item_id, "Bài người duyệt từ chối huỷ sai quyền.", human=True,
        )
        self._mark_unknown_review(job["id"], "unknown_write_needs_review")
        with self.assertRaises(PublishError) as forbidden:
            self.publish().cancel(TENANT_A, "editor-a", job["id"], reason="không đủ quyền")
        self.assertEqual((forbidden.exception.status, forbidden.exception.code), (403, "forbidden"))
        with self.assertRaises(PublishError) as scoped:
            self.publish().cancel(
                TENANT_A, "admin-a", job["id"], reason="sai phạm vi", client_scope=[CLIENT_A2],
            )
        self.assertEqual(scoped.exception.status, 404)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE publish_jobs
                   SET lease_owner = 'e11-worker', lease_expires_at = %s
                 WHERE id = %s
                """,
                (CLOCK + timedelta(minutes=5), job["id"]),
            )
        with self.assertRaises(PublishError) as leased:
            self.publish().cancel(TENANT_A, "admin-a", job["id"], reason="còn lease")
        self.assertEqual((leased.exception.status, leased.exception.code), (409, "job_in_flight"))
        self.assertEqual(self._job_row(job["id"])["state"], "ON_HOLD")

        auto_item, _ = self.eligible(caption="Bài tự duyệt từ chối huỷ sai phạm vi.")
        auto_job, _auto_target, _ = self._unknown_write_job(
            auto_item, "Bài tự duyệt từ chối huỷ sai phạm vi.", human=False,
        )
        self._mark_unknown_review(auto_job["id"], "transport_unknown")
        with self.assertRaises(Ca1AutoError) as auto_scoped:
            self.auto().cancel_job(
                TENANT_A, "editor-a", auto_job["id"], reason="sai phạm vi", client_scope=[CLIENT_A2],
            )
        self.assertEqual(auto_scoped.exception.status, 404)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE publish_jobs
                   SET lease_owner = 'e11-worker', lease_expires_at = %s
                 WHERE id = %s
                """,
                (CLOCK + timedelta(minutes=5), auto_job["id"]),
            )
        with self.assertRaises((PublishError, Ca1AutoError)) as auto_leased:
            self.auto().cancel_job(TENANT_A, "editor-a", auto_job["id"], reason="còn lease")
        self.assertEqual((auto_leased.exception.status, auto_leased.exception.code), (409, "job_in_flight"))
        self.assertEqual(self._job_row(auto_job["id"])["state"], "ON_HOLD")

        published_item, _ = self.eligible(caption="Bài đã đăng không huỷ.")
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", published_item)
        published, _fake, _published_target = self.publish_auto(published_item)
        self.assertEqual(published["state"], "PUBLISHED")
        with self.assertRaises(PublishError) as already:
            self.publish().cancel(TENANT_A, "admin-a", published["id"], reason="đã đăng")
        self.assertEqual((already.exception.status, already.exception.code), (409, "already_published"))


class TestApiAndRls(_Base):
    def test_scope_kind_and_uuid(self) -> None:
        status, body = dispatch_ca1_auto(
            _Deps(self.app_connect), _Who(client_scope=None), "GET", "/content-ca1-auto/log",
            {"client_id": CLIENT_A}, b"",
        )
        self.assertIn(status, {200, 404})
        if status == 200:
            self.assertEqual(body.get("rows"), [])
        status, _body = dispatch_ca1_auto(
            _Deps(self.app_connect), _Who(client_scope=[CLIENT_A2]), "GET", "/content-ca1-auto/log",
            {"client_id": CLIENT_A}, b"",
        )
        self.assertEqual(status, 404)
        status, _body = dispatch_ca1_auto(
            _Deps(self.app_connect), _Who(kind="client"), "GET", "/content-ca1-auto/me", {}, b"",
        )
        self.assertEqual(status, 404)
        status, body = dispatch_ca1_auto(
            _Deps(self.app_connect), _Who(), "GET", "/content-ca1-auto/log", {"client_id": "bad"}, b"",
        )
        self.assertEqual(status, 400)

    def test_rls_hides_other_tenant_and_client(self) -> None:
        item_id, _ = self.eligible()
        self.approval().submit(TENANT_A, CLIENT_A, "editor-a", item_id)
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_B,))
                cur.execute("SELECT count(*) FROM content_auto_approvals WHERE content_item_id = %s", (item_id,))
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                cur.execute("SELECT set_config('app.client_id', %s, true)", (CLIENT_A2,))
                cur.execute("SELECT count(*) FROM content_trust_scores WHERE client_id = %s", (CLIENT_A,))
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute("SELECT count(*) FROM content_auto_approvals WHERE content_item_id = %s", (item_id,))
                self.assertEqual(cur.fetchone()[0], 0)
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
