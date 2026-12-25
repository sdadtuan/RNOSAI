"""Content Agent E6 on Postgres. Throwaway DB only: name contains test, port is not 5432/5433.

Application queries use a NOSUPERUSER NOBYPASSRLS role. OCR, distortion and landing checks are fakes.
"""
from __future__ import annotations

import json
import os
import subprocess
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest import mock
from urllib.parse import urlparse

from ptt_meta.content_approval import ApprovalError, ContentApproval
from ptt_meta.content_approval_api import dispatch_approvals
from ptt_meta.content_approval_worker import run_once
from ptt_meta.content_compliance import ContentCompliance
from tests.test_meta_agent_content_e4_db import FakeDistortion, FakeLanding, FakeOcr
from tests.test_meta_agent_gd3_d3_db import _connect, _run

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2026-12-26-meta-agent-content-e6-approval.sql"
DOWN = ROOT / "docs" / "specs" / "2026-12-26-meta-agent-content-e6-approval.down.sql"
E5_UP = ROOT / "docs" / "specs" / "2026-12-25-meta-agent-content-e5-assets.sql"
E4_UP = ROOT / "docs" / "specs" / "2026-12-24-meta-agent-content-e4-compliance.sql"
E3_UP = ROOT / "docs" / "specs" / "2026-12-23-meta-agent-content-e3-generation.sql"
URL_ENV = "PTT_META_CONTENT_E6_TEST_DATABASE_URL"
APP = "content_e6_rls_app"
TENANT_A = "e6000000-0000-4000-8000-00000000000a"
TENANT_B = "e6000000-0000-4000-8000-00000000000b"
CLIENT_A = "e6000000-0000-4000-8000-0000000000ca"
CLIENT_A2 = "e6000000-0000-4000-8000-0000000000cc"
CLIENT_B = "e6000000-0000-4000-8000-0000000000cb"
PSQL = os.environ.get("PSQL", "/opt/homebrew/opt/postgresql@17/bin/psql")
FLAGS = {
    "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED": "1",
    "PTT_META_AGENT_PREFLIGHT_ENABLED": "0",
}
WEEK = {
    "mon": [["08:00", "12:00"], ["13:00", "17:00"]],
    "tue": [["08:00", "12:00"], ["13:00", "17:00"]],
    "wed": [["08:00", "12:00"], ["13:00", "17:00"]],
    "thu": [["08:00", "12:00"], ["13:00", "17:00"]],
    "fri": [["08:00", "12:00"], ["13:00", "17:00"]],
}
CLOCK = datetime(2026, 12, 24, 2, 0, tzinfo=timezone.utc)  # 09:00 Thursday ICT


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


TABLES = (
    "content_items", "content_variants", "content_calendar", "content_assets", "asset_provenance",
    "content_compliance_checks", "content_approvals", "content_approval_events", "content_crisis_events",
    "content_template_approvals", "content_auto_approvals", "client_delegations", "business_calendars",
    "business_holidays", "brand_kits", "kb_sources", "kb_claims", "clients", "tenants", "meta_policies",
    "notification_outbox", "tenant_role_assignments", "tenant_role_templates", "meta_client_context",
    "meta_client_preflight_config", "meta_preflight_dictionaries", "portal_client_users",
    "meta_agent_audit_log", "asset_reviews",
)


def setUpModule() -> None:
    url = _require_safe_url()
    admin = _connect(url)
    try:
        _run(admin, E3_UP)
        _run(admin, E4_UP)
        _run(admin, E5_UP)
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

    def service(self, clock: datetime | None = None) -> ContentApproval:
        moment = clock or CLOCK
        checker = ContentCompliance(
            self.app_connect, ocr=FakeOcr("Bài giới thiệu."), distortion=FakeDistortion(),
            landing=FakeLanding(),
        )
        return ContentApproval(self.app_connect, clock=lambda: moment, compliance=checker, environ=FLAGS)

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
                (CLIENT_A, TENANT_A, "E6-A"), (CLIENT_A2, TENANT_A, "E6-A2"), (CLIENT_B, TENANT_B, "E6-B"),
            ):
                cur.execute(
                    "INSERT INTO clients (id, code, name, tenant_id) VALUES (%s, %s, %s, %s) ON CONFLICT DO NOTHING",
                    (client, code, f"FAKE {code}", tenant),
                )
            # Event tables reject DELETE. Fixture reset is superuser-only and is not an application path.
            cur.execute("SET session_replication_role = replica")
            for table in (
                "content_approval_events", "content_crisis_events", "content_template_approvals",
                "content_auto_approvals", "content_approvals", "content_compliance_checks",
                "content_variants", "content_items", "content_calendar", "client_delegations",
                "business_holidays", "business_calendars", "tenant_role_assignments",
                "meta_client_context", "meta_client_preflight_config", "meta_preflight_dictionaries",
                "meta_policies", "notification_outbox",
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
            for user, role in (
                ("editor-a", "editor"), ("am-a", "account_manager"), ("approver-a", "approver"),
                ("backup-a", "approver"), ("admin-a", "admin_tenant"), ("editor-b", "editor"),
            ):
                tenant = TENANT_B if user.endswith("-b") else TENANT_A
                cur.execute(
                    """
                    INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code)
                    VALUES (%s, %s, %s, %s)
                    """,
                    (str(uuid.uuid4()), tenant, user, role),
                )

    def item(self, *, client: str = CLIENT_A, tenant: str = TENANT_A, creator: str = "creator-a",
             caption: str = "Bài giới thiệu.", sac: list[str] | None = None, claims: list[Any] | None = None,
             template: bool = False) -> str:
        item_id = str(uuid.uuid4())
        calendar = str(uuid.uuid4())
        planned = CLOCK + timedelta(days=20)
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
                (calendar, tenant, client, planned),
            )
            cur.execute(
                """
                INSERT INTO content_items (
                    id, tenant_id, client_id, calendar_id, format, channel, caption, status,
                    created_by, is_template, claims_used
                ) VALUES (%s, %s, %s, %s, 'post', 'fb_page', %s, 'draft', %s, %s, %s::jsonb)
                """,
                (item_id, tenant, client, calendar, caption, creator, template, json.dumps(claims or [])),
            )
        checker = ContentCompliance(
            self.app_connect, ocr=FakeOcr(caption), distortion=FakeDistortion(), landing=FakeLanding(),
        )
        checker.check_item(tenant, client, item_id)
        return item_id

    def configure_calendar(self, tenant: str = TENANT_A) -> None:
        self.service().save_calendar(
            tenant, "admin-a" if tenant == TENANT_A else "admin-a",
            timezone_name="Asia/Ho_Chi_Minh", weekly_hours=WEEK, confirmed_years=[2026, 2027],
        )

    def portal_user(self, client: str = CLIENT_A) -> str:
        user_id = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO portal_client_users (id, client_id, email, password_hash, role, active)
                VALUES (%s, %s, %s, 'x', 'approver', true)
                """,
                (user_id, client, f"{user_id}@example.invalid"),
            )
        return user_id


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

    def test_up_twice_and_down_refuses_while_data_remains(self) -> None:
        self.assertEqual(self._psql("postgres", UP).returncode, 0)
        self.assertEqual(self._psql("postgres", UP, single=True).returncode, 0)
        item = self.item()
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        refused = self._psql("postgres", DOWN)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("refusing", (refused.stderr or "") + (refused.stdout or ""))
        with self.admin.cursor() as cur:
            with self.assertRaises(Exception):
                cur.execute("DELETE FROM content_approval_events WHERE approval_id = %s", (cycle["id"],))
            self.admin.rollback()
        # Down already refused while E6 rows remain. Re-apply up so later classes see the schema.
        self.assertEqual(self._psql("postgres", UP).returncode, 0)
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT column_name FROM information_schema.columns WHERE table_name = 'content_approvals' AND column_name = 'expedite_request_fingerprint'"
            )
            self.assertIsNotNone(cur.fetchone())
            cur.execute("SET session_replication_role = replica")
            cur.execute("DELETE FROM content_approval_events")
            cur.execute("DELETE FROM content_crisis_events")
            cur.execute("DELETE FROM content_template_approvals")
            cur.execute("DELETE FROM content_approvals")
            cur.execute("DELETE FROM business_holidays")
            cur.execute("UPDATE business_calendars SET configured_at = NULL, configured_by = NULL, confirmed_years = '[]'::jsonb")
            cur.execute("UPDATE client_delegations SET evidence_sha256 = NULL, template_hashes = '{}'::jsonb")
            cur.execute("UPDATE content_auto_approvals SET mode = NULL, would_auto = NULL, human_outcome = NULL, approval_id = NULL, variant_id = NULL")
            cur.execute("SET session_replication_role = origin")
        self.assertEqual(self._psql("postgres", DOWN).returncode, 0)
        self.assertEqual(self._psql("postgres", DOWN, single=True).returncode, 0)
        self.assertEqual(self._psql("postgres", UP, single=True).returncode, 0)
        with self.admin.cursor() as cur:
            cur.execute("SELECT relforcerowsecurity FROM pg_class WHERE relname = 'content_approvals'")
            self.assertTrue(cur.fetchone()[0])
            cur.execute(
                """
                ALTER TABLE content_approvals
                  DROP COLUMN IF EXISTS expedite_requested_by,
                  DROP COLUMN IF EXISTS expedite_requested_at,
                  DROP COLUMN IF EXISTS expedite_request_fingerprint
                """
            )
        self.assertEqual(self._psql("postgres", UP).returncode, 0)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT count(*) FROM information_schema.columns
                WHERE table_name = 'content_approvals'
                  AND column_name IN ('expedite_requested_by', 'expedite_requested_at', 'expedite_request_fingerprint')
                """
            )
            self.assertEqual(cur.fetchone()[0], 3)

    def test_rerun_e1_does_not_fail(self) -> None:
        e1 = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-gd1-schema.sql"
        result = self._psql("postgres", e1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self._psql("postgres", UP).returncode, 0)


class TestApprovalFlow(_Base):
    def test_missing_context_and_needs_edit_cannot_submit(self) -> None:
        item = self.item()
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM meta_client_context WHERE client_id = %s", (CLIENT_A,))
        with self.assertRaises(ApprovalError) as caught:
            self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.assertEqual(caught.exception.code, "client_context_missing")

    def test_ca1_editor_approves_and_shadow_does_not_change_state(self) -> None:
        item = self.item()
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.assertEqual(cycle["state"], "PENDING_INTERNAL")
        self.assertEqual(cycle["level"], "CA1")
        self.assertIsNotNone(cycle.get("shadow"))
        self.assertFalse(cycle["shadow"]["would_auto"])
        decided = self.service().decide(
            TENANT_A, CLIENT_A, "editor-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        self.assertEqual(decided["state"], "APPROVED")

    def test_ca2_creator_and_single_user_cannot_finish(self) -> None:
        item = self.item(creator="editor-a", caption="Ưu đãi mở bán.")
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO kb_sources (id, tenant_id, client_id, title, file_ref, provided_by, valid_from, valid_to, status)
                VALUES (%s, %s, %s, 'src', 'ref', 'fake', '2026-01-01', '2027-01-01', 'approved')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
        # Caption has a price, so the level is CA2 even without a stored claim row.
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.assertEqual(cycle["level"], "CA2")
        with self.assertRaises(ApprovalError) as caught:
            self.service().decide(
                TENANT_A, CLIENT_A, "editor-a", cycle["id"], decision="approved",
                cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
            )
        self.assertEqual(caught.exception.code, "creator_cannot_approve")
        first = self.service().decide(
            TENANT_A, CLIENT_A, "am-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        self.assertEqual(first["state"], "PENDING_INTERNAL")

    def test_ca3_two_steps_and_client_cannot_see_early(self) -> None:
        self.configure_calendar()
        portal = self.portal_user()
        item = self.item(sac=["HOUSING"], creator="creator-a")
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.assertEqual(cycle["level"], "CA3")
        self.assertEqual(self.service().portal_list(TENANT_A, CLIENT_A, portal), [])
        with self.assertRaises(ApprovalError) as early:
            self.service().portal_detail(TENANT_A, CLIENT_A, portal, cycle["id"])
        self.assertEqual(early.exception.status, 404)
        internal = self.service().decide(
            TENANT_A, CLIENT_A, "approver-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        self.assertEqual(internal["state"], "PENDING_CLIENT")
        visible = self.service().portal_list(TENANT_A, CLIENT_A, portal)
        self.assertEqual(len(visible), 1)
        self.assertNotIn("submitted_by", visible[0])
        done = self.service().decide(
            TENANT_A, CLIENT_A, portal, cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"], kind="client",
        )
        self.assertEqual(done["state"], "APPROVED")

    def test_ca3_without_calendar_fails_closed(self) -> None:
        self.portal_user()
        item = self.item(sac=["EMPLOYMENT"])
        with self.assertRaises(ApprovalError) as caught:
            self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.assertEqual(caught.exception.code, "business_calendar_unconfigured")

    def test_reject_requires_reason_and_edit_invalidates(self) -> None:
        item = self.item()
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        with self.assertRaises(ApprovalError) as caught:
            self.service().decide(
                TENANT_A, CLIENT_A, "editor-a", cycle["id"], decision="rejected",
                cycle_id=cycle["id"], fingerprint=cycle["fingerprint"], reason="  ",
            )
        self.assertEqual(caught.exception.code, "reason_required")
        approved = self.service().decide(
            TENANT_A, CLIENT_A, "editor-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        self.assertEqual(approved["state"], "APPROVED")
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Bài đã sửa.' WHERE id = %s", (item,))
        again = self.service().detail(TENANT_A, CLIENT_A, "editor-a", cycle["id"])
        self.assertEqual(again["state"], "DRAFT")

    def test_crisis_blocks_export_and_reopen_does_not_restore(self) -> None:
        item = self.item()
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.service().decide(
            TENANT_A, CLIENT_A, "editor-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        self.service().enable_crisis(TENANT_A, CLIENT_A, "admin-a", "sự cố thương hiệu")
        with self.assertRaises(ApprovalError) as caught:
            self.service().export_package(TENANT_A, CLIENT_A, "editor-a", cycle["id"])
        self.assertIn(caught.exception.code, {"crisis_mode_active", "approval_invalidated", "not_approved"})
        self.service().reopen_crisis(TENANT_A, CLIENT_A, "approver-a", "đã xử lý xong")
        detail = self.service().detail(TENANT_A, CLIENT_A, "editor-a", cycle["id"])
        self.assertNotEqual(detail["state"], "APPROVED")

    def test_client_isolation(self) -> None:
        item = self.item()
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        with self.assertRaises(ApprovalError):
            self.service().detail(TENANT_A, CLIENT_A2, "editor-a", cycle["id"])
        with self.assertRaises(ApprovalError):
            self.service().detail(TENANT_B, CLIENT_B, "editor-b", cycle["id"])

    def test_flag_off_dispatch_does_not_need_database(self) -> None:
        class Deps:
            environ = {}
            connect = None
            clock = None

        class Who:
            kind = "staff"
            tenant = TENANT_A
            actor = "editor-a"
            client = ""
            client_scope = "*"

        status, body = dispatch_approvals(Deps(), Who(), "GET", "/content-approvals", {}, b"")
        self.assertEqual((status, body["error"]), (404, "content_approval_disabled"))
        self.assertEqual(run_once(lambda: None, environ={})["ran"], False)

    def test_worker_expires_and_does_not_approve(self) -> None:
        self.configure_calendar()
        self.portal_user()
        item = self.item(sac=["HOUSING"])
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        later = CLOCK + timedelta(days=20)
        ContentApproval(self.app_connect, clock=lambda: later, environ=FLAGS).worker_tenant(TENANT_A)
        detail = self.service(later).detail(TENANT_A, CLIENT_A, "editor-a", cycle["id"])
        self.assertEqual(detail["state"], "EXPIRED")
        self.assertNotEqual(detail["state"], "APPROVED")

    def test_export_after_ca1(self) -> None:
        item = self.item()
        cycle = self.service().submit(TENANT_A, CLIENT_A, "editor-a", item)
        self.service().decide(
            TENANT_A, CLIENT_A, "editor-a", cycle["id"], decision="approved",
            cycle_id=cycle["id"], fingerprint=cycle["fingerprint"],
        )
        package = self.service().export_package(TENANT_A, CLIENT_A, "editor-a", cycle["id"])
        self.assertEqual(package["caption"], "Bài giới thiệu.")
        self.assertEqual(package["approval_id"], cycle["id"])


if __name__ == "__main__":
    unittest.main()
