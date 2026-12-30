"""Content Agent 2B on Postgres. Throwaway DB only: name contains test, port is not 5432/5433."""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
import unittest
import uuid
from datetime import date, timedelta
from io import BytesIO
from pathlib import Path
from typing import Any
from unittest import mock
from urllib.parse import urlparse

from PIL import Image

from ptt_meta.brand_kb import add_claim, create_source
from ptt_meta.content_approval import ApprovalError, ContentApproval
from ptt_meta.content_compliance import BLOCK, NEEDS_EDIT, PASS, ContentCompliance, content_compliance_gate
from ptt_meta.content_image_checks import IMAGE_CHECK_FLAG
from ptt_meta.content_kill import ContentKill
from ptt_meta.content_post_requests import ContentPostRequests
from ptt_meta.content_publish import ContentPublish, PublishError, REAL_FLAG
from ptt_meta.preflight import TrustedConfig
from tests.meta_agent_net_guard import block_outbound_network
from tests.test_meta_agent_content_e4_db import FakeDistortion, FakeLanding, FakeOcr, TRUSTED
from tests.test_meta_agent_gd3_d3_db import _connect, _run

ROOT = Path(__file__).resolve().parents[1]
E3_UP = ROOT / "docs" / "specs" / "2026-12-23-meta-agent-content-e3-generation.sql"
E4_UP = ROOT / "docs" / "specs" / "2026-12-24-meta-agent-content-e4-compliance.sql"
E5_UP = ROOT / "docs" / "specs" / "2026-12-25-meta-agent-content-e5-assets.sql"
E6_UP = ROOT / "docs" / "specs" / "2026-12-26-meta-agent-content-e6-approval.sql"
E7_UP = ROOT / "docs" / "specs" / "2026-12-27-meta-agent-content-e7-channels.sql"
E8_UP = ROOT / "docs" / "specs" / "2026-12-28-meta-agent-content-e8-publish-queue.sql"
E9_UP = ROOT / "docs" / "specs" / "2026-12-29-meta-agent-content-e9-safety-takedown.sql"
URL_ENV = "PTT_META_CONTENT_2B_TEST_DATABASE_URL"
APP = "content_2b_rls_app"
TENANT_A = "b2000000-0000-4000-8000-00000000000a"
TENANT_B = "b2000000-0000-4000-8000-00000000000b"
CLIENT_A = "b2000000-0000-4000-8000-0000000000ca"
CLIENT_B = "b2000000-0000-4000-8000-0000000000cb"
FLAG = "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED"
CLAIM = "PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED"
INDUSTRY = "dịch vụ"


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


def _png(width: int = 200, height: int = 200) -> bytes:
    image = Image.new("RGB", (width, height), (30, 60, 90))
    out = BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


class MapOcr:
    def __init__(self, texts: dict[str, str | None]) -> None:
        self.texts = texts

    def read_text(self, asset: Any) -> str | None:
        return self.texts.get(str(asset.get("id")), "")


def setUpModule() -> None:
    url = _require_safe_url()
    admin = _connect(url)
    try:
        for path in (E3_UP, E4_UP, E5_UP, E6_UP, E7_UP, E8_UP, E9_UP):
            _run(admin, path)
        with admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP,))
            if cur.fetchone():
                cur.execute(f"DROP OWNED BY {APP}")
                cur.execute(f"DROP ROLE {APP}")
            cur.execute(f"CREATE ROLE {APP} NOSUPERUSER NOBYPASSRLS NOLOGIN")
            for table in (
                "content_items", "content_variants", "content_calendar", "content_assets", "asset_provenance",
                "content_compliance_checks", "brand_kits", "kb_sources", "kb_claims", "clients",
                "meta_client_preflight_config", "meta_preflight_dictionaries", "meta_client_context",
                "meta_policies", "asset_reviews", "content_approvals", "content_approval_events",
                "publish_jobs", "publish_targets", "meta_connections", "tenant_role_assignments",
                "tenant_role_templates", "meta_kill_switches", "content_kill_actions",
                "content_post_requests", "meta_agent_audit_log", "notification_outbox",
            ):
                cur.execute(
                    "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = %s",
                    (table,),
                )
                if cur.fetchone():
                    cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {table} TO {APP}")
            cur.execute("SELECT 1 FROM pg_proc WHERE proname = 'ptt_meta_k0_active'")
            if cur.fetchone():
                cur.execute(f"GRANT EXECUTE ON FUNCTION ptt_meta_k0_active() TO {APP}")
    finally:
        admin.close()


class _Base(unittest.TestCase):
    url: str
    admin: Any
    store_dir: str

    @classmethod
    def setUpClass(cls) -> None:
        cls.url = _require_safe_url()
        cls.admin = _connect(cls.url)
        cls.store_dir = tempfile.mkdtemp(prefix="content-2b-")
        cls.flags = mock.patch.dict(os.environ, {
            FLAG: "1",
            CLAIM: "1",
            IMAGE_CHECK_FLAG: "1",
            "PTT_META_AGENT_PREFLIGHT_ENABLED": "0",
            "PTT_META_ASSET_STORAGE_DIR": cls.store_dir,
        })
        cls.flags.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.flags.stop()
        cls.admin.close()

    def setUp(self) -> None:
        self._net = block_outbound_network()
        self._net.__enter__()
        with self.admin.cursor() as cur:
            for tenant, name in ((TENANT_A, "A"), (TENANT_B, "B")):
                cur.execute("INSERT INTO tenants (id, name) VALUES (%s, %s) ON CONFLICT DO NOTHING",
                            (tenant, f"FAKE {name}"))
            for client, tenant, code in ((CLIENT_A, TENANT_A, "2B-A"), (CLIENT_B, TENANT_B, "2B-B")):
                cur.execute(
                    "INSERT INTO clients (id, code, name, tenant_id) VALUES (%s, %s, %s, %s) ON CONFLICT DO NOTHING",
                    (client, code, f"FAKE {code}", tenant),
                )
            for table in ("content_post_requests", "content_kill_actions", "publish_jobs", "publish_targets",
                          "meta_connections", "content_approvals", "content_compliance_checks", "asset_reviews",
                          "asset_provenance", "content_assets", "content_items", "kb_claims", "kb_sources",
                          "meta_preflight_dictionaries", "meta_client_preflight_config", "meta_client_context",
                          "meta_policies", "tenant_role_assignments", "meta_kill_switches"):
                cur.execute(
                    "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = %s",
                    (table,),
                )
                if cur.fetchone():
                    cur.execute(f"DELETE FROM {table} WHERE tenant_id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            for user, role in (("admin-a", "admin_tenant"), ("editor-a", "editor"), ("approver-a", "approver")):
                cur.execute(
                    "INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, %s)",
                    (str(uuid.uuid4()), TENANT_A, user, role),
                )
            for client, tenant in ((CLIENT_A, TENANT_A), (CLIENT_B, TENANT_B)):
                cur.execute(
                    """
                    INSERT INTO meta_client_preflight_config (
                        id, tenant_id, client_id, industry, allowed_domains, allowed_locations,
                        declared_by, approved_by, status
                    ) VALUES (%s, %s, %s, %s, '["example.invalid"]'::jsonb, '["VN"]'::jsonb, 'fake', 'fake', 'đã duyệt')
                    """,
                    (str(uuid.uuid4()), tenant, client, INDUSTRY),
                )
                cur.execute(
                    """
                    INSERT INTO meta_preflight_dictionaries (id, tenant_id, client_id, industry, term, severity)
                    VALUES (%s, %s, %s, %s, 'cấm-xyz', 'BLOCK')
                    """,
                    (str(uuid.uuid4()), tenant, client, INDUSTRY),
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
                    (str(uuid.uuid4()), tenant, client,
                     json.dumps({"content_compliance": {"restricted_industries": []}})),
                )

    def tearDown(self) -> None:
        self._net.__exit__(None, None, None)

    def app_connect(self) -> Any:
        conn = _connect(self.url, autocommit=False)
        with conn.cursor() as cur:
            cur.execute(f"SET ROLE {APP}")
        conn.commit()
        return conn

    def _item(self, *, caption: str = "Bài giới thiệu.", fmt: str = "photo", tenant: str = TENANT_A,
              client: str = CLIENT_A) -> str:
        item = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_items (id, tenant_id, client_id, format, channel, caption, status)
                VALUES (%s, %s, %s, %s, 'fb_page', %s, 'draft')
                """,
                (item, tenant, client, fmt, caption),
            )
        return item

    def _asset(self, item: str, *, text_ok: bool = True, origin: str = "designer",
               ratio: str = "1:1", width: int = 200, height: int = 200, mime: str = "image/png",
               tenant: str = TENANT_A, client: str = CLIENT_A, params: dict[str, Any] | None = None,
               reviewed: bool = True) -> tuple[str, Path]:
        asset = str(uuid.uuid4())
        data = _png(width, height) if mime.startswith("image/") else b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 20
        digest = hashlib.sha256(data).hexdigest()
        ext = "png" if mime == "image/png" else "mp4"
        key = f"tenant/{tenant}/client/{client}/{asset}.{ext}"
        path = Path(self.store_dir) / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_assets (
                    id, tenant_id, client_id, content_item_id, aspect_ratio, mime, bytes, storage_ref,
                    origin, content_sha256, selected
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, true)
                """,
                (asset, tenant, client, item, ratio, mime, len(data), key, origin, digest),
            )
            cur.execute(
                "INSERT INTO asset_provenance (tenant_id, asset_id, params) VALUES (%s, %s, %s::jsonb)",
                (tenant, asset, json.dumps(params or {})),
            )
            if reviewed:
                cur.execute(
                    """
                    INSERT INTO asset_reviews (
                      tenant_id, client_id, asset_id, content_sha256, reviewed_by,
                      hands_face_ok, text_ok, logo_ok, figures_ok, identifiable_real_person, passed
                    ) VALUES (%s, %s, %s, %s, '2b-fixture', true, %s, true, true, false, true)
                    """,
                    (tenant, client, asset, digest, text_ok),
                )
        return asset, path

    def checker(self, texts: dict[str, str | None], **kwargs: Any) -> ContentCompliance:
        opts = {
            "ocr": MapOcr(texts),
            "distortion": FakeDistortion(),
            "landing": FakeLanding(),
            "trusted": TRUSTED,
        }
        opts.update(kwargs)
        return ContentCompliance(self.app_connect, **opts)

    def _claim(self, *, text: str, value: float, unit: str = "VND") -> str:
        today = date.today()
        source = create_source(
            self.admin, tenant_id=TENANT_A, client_id=CLIENT_A, title="FAKE", file_ref="fake://kb",
            provided_by="fake", valid_from=today - timedelta(days=1), valid_to=today + timedelta(days=30),
        )
        claim = add_claim(
            self.admin, tenant_id=TENANT_A, client_id=CLIENT_A, source_id=source, claim_type="gia",
            text=text, valid_from=today - timedelta(days=1), valid_to=today + timedelta(days=30),
            value_num=value, unit=unit, currency="VND",
        )
        with self.admin.cursor() as cur:
            cur.execute("UPDATE kb_sources SET status = 'đã duyệt', approved_at = NOW() WHERE id = %s", (source,))
        return claim


class TestImageCompliance(_Base):
    def test_caption_ok_wrong_price_on_image_is_block(self) -> None:
        self._claim(text="2 tỷ", value=2000000000)
        item = self._item(caption="Giá 2 tỷ.")
        asset, _path = self._asset(item)
        view = self.checker({asset: "Giá 3 tỷ"}).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], BLOCK, view["results"])

    def test_image_price_matching_kb_passes_claim_rule(self) -> None:
        self._claim(text="2 tỷ", value=2000000000)
        item = self._item(caption="Giá 2 tỷ.")
        asset, _path = self._asset(item)
        view = self.checker({asset: "Giá 2 tỷ"}).check_item(TENANT_A, CLIENT_A, item)
        rules = [row for row in view["results"]["rules"] if row["code"] == "FR-17.22" and row.get("asset_id") == asset]
        self.assertTrue(rules)
        self.assertEqual(rules[0]["verdict"], PASS, view["results"])

    def test_banned_term_on_image_blocks(self) -> None:
        item = self._item(caption="Bài giới thiệu.")
        asset, _path = self._asset(item)
        view = self.checker({asset: "có chữ cấm-xyz"}).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], BLOCK, view["results"])

    def test_ai_real_estate_missing_illustration_label_blocks(self) -> None:
        item = self._item(caption="Dự án mới. ảnh minh họa")
        asset, _path = self._asset(item, origin="ai_generated", params={"photorealistic": True, "real_estate_project": True})
        view = self.checker({asset: ""}).check_item(TENANT_A, CLIENT_A, item)
        labels = [row for row in view["results"]["rules"] if row["code"] == "FR-17.30"]
        self.assertTrue(labels)
        self.assertEqual(labels[0]["verdict"], BLOCK, view["results"])

    def test_carousel_one_bad_image_blocks_the_item(self) -> None:
        item = self._item(caption="Bài giới thiệu.", fmt="carousel")
        good, _ = self._asset(item)
        bad, _ = self._asset(item)
        view = self.checker({good: "ổn", bad: "cấm-xyz"}).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], BLOCK, view["results"])

    def test_ai_unreviewed_or_old_hash_is_needs_edit(self) -> None:
        item = self._item()
        asset, _ = self._asset(item, origin="ai_generated", reviewed=False, params={"photorealistic": True})
        view = self.checker({asset: ""}).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], NEEDS_EDIT, view["results"])
        item2 = self._item()
        asset2, _ = self._asset(item2, origin="ai_generated", params={"photorealistic": True})
        with self.admin.cursor() as cur:
            cur.execute("UPDATE asset_reviews SET content_sha256 = 'old-hash' WHERE asset_id = %s", (asset2,))
        view2 = self.checker({asset2: ""}).check_item(TENANT_A, CLIENT_A, item2)
        self.assertEqual(view2["verdict"], NEEDS_EDIT, view2["results"])

    def test_stretched_image_is_needs_edit(self) -> None:
        item = self._item()
        asset, _ = self._asset(item, width=200, height=120, ratio="1:1")
        from ptt_meta.content_image_checks import PillowDistortionDetector
        view = self.checker({asset: ""}, distortion=PillowDistortionDetector()).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], NEEDS_EDIT, view["results"])

    def test_expired_kb_blocks_gate(self) -> None:
        claim = self._claim(text="2 tỷ", value=2000000000)
        item = self._item(caption="Giá 2 tỷ.")
        asset, _ = self._asset(item)
        view = self.checker({asset: "Giá 2 tỷ"}).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], PASS, view["results"])
        with self.admin.cursor() as cur:
            cur.execute("UPDATE kb_claims SET valid_to = %s WHERE id = %s", (date.today() - timedelta(days=1), claim))
            cur.execute("UPDATE kb_sources SET valid_to = %s WHERE client_id = %s",
                        (date.today() - timedelta(days=1), CLIENT_A))
        conn = self.app_connect()
        try:
            gate = content_compliance_gate(conn, tenant_id=TENANT_A, client_id=CLIENT_A, item_id=item)
        finally:
            conn.close()
        self.assertFalse(gate["allowed"], gate)

    def test_other_tenant_cannot_read_image(self) -> None:
        item = self._item()
        asset, path = self._asset(item)
        stolen = Path(self.store_dir) / f"tenant/{TENANT_B}/client/{CLIENT_B}/{asset}.png"
        stolen.parent.mkdir(parents=True, exist_ok=True)
        stolen.write_bytes(path.read_bytes())
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_assets SET storage_ref = %s WHERE id = %s",
                (f"tenant/{TENANT_B}/client/{CLIENT_B}/{asset}.png", asset),
            )
        view = self.checker({asset: "ổn"}).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], NEEDS_EDIT, view["results"])

    def test_video_without_frame_check_is_needs_edit(self) -> None:
        item = self._item(fmt="reel")
        asset, _ = self._asset(item, mime="video/mp4", ratio="9:16")
        view = self.checker({asset: ""}).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], NEEDS_EDIT, view["results"])

    def test_claim_flag_off_is_needs_edit(self) -> None:
        item = self._item()
        asset, _ = self._asset(item)
        with mock.patch.dict(os.environ, {CLAIM: "0"}):
            view = self.checker({asset: "ổn"}).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], NEEDS_EDIT, view["results"])

    def test_designer_text_ok_false_after_pass_blocks_real_publish(self) -> None:
        item = self._item(caption="Bài giới thiệu.")
        asset, _ = self._asset(item, origin="designer", text_ok=True)
        view = self.checker({asset: "ổn"}).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], PASS, view["results"])
        conn = self.app_connect()
        try:
            allowed = content_compliance_gate(
                conn, tenant_id=TENANT_A, client_id=CLIENT_A, item_id=item, require_image_files=True,
            )
        finally:
            conn.close()
        self.assertTrue(allowed["allowed"], allowed)
        with self.admin.cursor() as cur:
            cur.execute("SELECT content_sha256 FROM content_assets WHERE id = %s", (asset,))
            digest = cur.fetchone()[0]
            cur.execute(
                """
                INSERT INTO asset_reviews (
                  tenant_id, client_id, asset_id, content_sha256, reviewed_by,
                  hands_face_ok, text_ok, logo_ok, figures_ok, identifiable_real_person, passed
                ) VALUES (%s, %s, %s, %s, '2b-recheck', true, false, true, true, false, false)
                """,
                (TENANT_A, CLIENT_A, asset, digest),
            )
        latest = self.checker({asset: "ổn"}).latest(TENANT_A, CLIENT_A, item)
        self.assertTrue(latest["stale"], latest)
        self.assertFalse(latest["schedule_allowed"], latest)
        conn = self.app_connect()
        try:
            gate = content_compliance_gate(
                conn, tenant_id=TENANT_A, client_id=CLIENT_A, item_id=item, require_image_files=True,
            )
        finally:
            conn.close()
        self.assertFalse(gate["allowed"], gate)
        approval = ContentApproval(self.app_connect, environ={
            "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED": "1", FLAG: "1", REAL_FLAG: "1",
        })
        conn = self.app_connect()
        try:
            with self.assertRaises(ApprovalError):
                approval._gate_version(conn, TENANT_A, CLIENT_A, item, None)
        finally:
            conn.close()
        again = self.checker({asset: "ổn"}).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(again["verdict"], NEEDS_EDIT, again["results"])


class TakedownGraph:
    def __init__(self, object_id: str) -> None:
        self.object_id = object_id
        self.alive = True
        self.calls: list[str] = []

    def __call__(self, method: str, url: str, headers: dict[str, str], body: dict[str, Any] | None = None):
        del headers, body
        self.calls.append(method)
        if method == "DELETE":
            self.alive = False
            return 200, {"success": True}
        if not self.alive:
            return 404, {"error": {"code": 100, "error_subcode": 33, "message": "does not exist"}}
        return 200, {"id": self.object_id, "is_published": True, "message": "Bài giới thiệu."}


class TestRealPublishGate(_Base):
    def _approved(self, item: str) -> str:
        approval = ContentApproval(self.app_connect, environ={
            "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED": "1", FLAG: "1",
        })
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                approval._scope(cur, TENANT_A, CLIENT_A)
                subject, _assets, _ctx = approval._load_subject(cur, TENANT_A, CLIENT_A, item, None)
                approval_id = str(uuid.uuid4())
                cur.execute(
                    """
                    INSERT INTO content_approvals (
                        id, tenant_id, client_id, content_item_id, level, state, fingerprint, approval_expires_at
                    ) VALUES (%s, %s, %s, %s, 'CA2', 'APPROVED', %s, NOW() + interval '2 days')
                    """,
                    (approval_id, TENANT_A, CLIENT_A, item, subject.get("fingerprint")),
                )
            conn.commit()
        finally:
            conn.close()
        return approval_id

    def _target(self) -> str:
        connection_id = str(uuid.uuid4())
        target_id = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_connections (
                    id, tenant_id, client_id, login_type, token_encrypted, token_expires_at,
                    granted_permissions, status, last_checked_at
                ) VALUES (%s, %s, %s, 'fb_login_business', %s, NOW() + interval '30 days',
                          '["pages_manage_posts"]'::jsonb, 'connected', NOW())
                """,
                (connection_id, TENANT_A, CLIENT_A, b"user"),
            )
            cur.execute(
                """
                INSERT INTO publish_targets (
                    id, tenant_id, client_id, connection_id, channel, page_id, display_name,
                    account_type, login_type, granted_permissions, page_tasks, ppa_status,
                    page_token_encrypted, status, last_checked_at
                ) VALUES (
                    %s, %s, %s, %s, 'fb_page', '111222', 'FAKE',
                    'PAGE', 'fb_login_business', '["pages_manage_posts"]'::jsonb, '["CREATE_CONTENT"]'::jsonb,
                    'completed', %s, 'connected', NOW()
                )
                """,
                (target_id, TENANT_A, CLIENT_A, connection_id, b"page"),
            )
        return target_id

    def _job(self, item: str, approval_id: str, target_id: str, *, state: str = "QUEUED",
             meta_object_id: str | None = None) -> str:
        job = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO publish_jobs (
                    id, tenant_id, client_id, content_item_id, approval_id, approval_fingerprint,
                    target_id, channel, planned_at, mode, state, idempotency_key, meta_object_id
                ) VALUES (%s, %s, %s, %s, %s, 'fp', %s, 'fb_page', NOW(), 'internal_publish', %s, %s, %s)
                """,
                (job, TENANT_A, CLIENT_A, item, approval_id, target_id, state, job, meta_object_id),
            )
        return job

    def test_real_publish_refuses_old_or_flag_off_checks(self) -> None:
        item = self._item()
        asset, path = self._asset(item)
        with mock.patch.dict(os.environ, {IMAGE_CHECK_FLAG: "0"}):
            view = ContentCompliance(
                self.app_connect, ocr=FakeOcr(""), distortion=FakeDistortion(), landing=FakeLanding(), trusted=TRUSTED,
            ).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], PASS, view["results"])
        self._approved(item)
        conn = self.app_connect()
        try:
            gate = content_compliance_gate(
                conn, tenant_id=TENANT_A, client_id=CLIENT_A, item_id=item, require_image_files=True,
            )
        finally:
            conn.close()
        self.assertFalse(gate["allowed"], gate)
        self.assertIn(gate["reason"], {"compliance_stale", "image_check_2b_required"})
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                publish = ContentPublish(self.app_connect, environ={
                    FLAG: "1", REAL_FLAG: "1", "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED": "1",
                    "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED": "1",
                })
                publish._scope(cur, TENANT_A, CLIENT_A)
                with self.assertRaises(PublishError) as caught:
                    publish.recheck(conn, cur, TENANT_A, CLIENT_A, item, None, str(uuid.uuid4()), require_future=False)
                self.assertEqual(caught.exception.code, "compliance_not_pass")
        finally:
            conn.close()
        view2 = self.checker({asset: ""}).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view2["verdict"], PASS, view2["results"])
        with mock.patch.dict(os.environ, {IMAGE_CHECK_FLAG: "0", REAL_FLAG: "1"}):
            conn = self.app_connect()
            try:
                gate_off = content_compliance_gate(
                    conn, tenant_id=TENANT_A, client_id=CLIENT_A, item_id=item, require_image_files=True,
                )
            finally:
                conn.close()
        self.assertFalse(gate_off["allowed"], gate_off)
        path.write_bytes(_png(180, 180))
        conn = self.app_connect()
        try:
            gate = content_compliance_gate(
                conn, tenant_id=TENANT_A, client_id=CLIENT_A, item_id=item, require_image_files=True,
            )
        finally:
            conn.close()
        self.assertFalse(gate["allowed"], gate)
        self.assertEqual(gate["reason"], "image_file_changed")

    def test_e6_and_ca1_cannot_real_publish_without_2b(self) -> None:
        item = self._item()
        asset, _ = self._asset(item)
        with mock.patch.dict(os.environ, {IMAGE_CHECK_FLAG: "0"}):
            ContentCompliance(
                self.app_connect, ocr=FakeOcr(""), distortion=FakeDistortion(), landing=FakeLanding(), trusted=TRUSTED,
            ).check_item(TENANT_A, CLIENT_A, item)
        approval = ContentApproval(self.app_connect, environ={
            "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED": "1", FLAG: "1", REAL_FLAG: "1",
        })
        conn = self.app_connect()
        try:
            with self.assertRaises(ApprovalError) as caught:
                approval._gate_version(conn, TENANT_A, CLIENT_A, item, None)
            self.assertIn(caught.exception.code, {"compliance_stale", "image_check_2b_required", "compliance_not_pass"})
        finally:
            conn.close()
        with mock.patch.dict(os.environ, {REAL_FLAG: "1", IMAGE_CHECK_FLAG: "0"}):
            conn = self.app_connect()
            try:
                gate = content_compliance_gate(
                    conn, tenant_id=TENANT_A, client_id=CLIENT_A, item_id=item, require_image_files=True,
                )
            finally:
                conn.close()
        self.assertFalse(gate["allowed"], gate)
        self.checker({asset: ""}).check_item(TENANT_A, CLIENT_A, item)
        with mock.patch.dict(os.environ, {REAL_FLAG: "1"}):
            conn = self.app_connect()
            try:
                allowed = content_compliance_gate(
                    conn, tenant_id=TENANT_A, client_id=CLIENT_A, item_id=item, require_image_files=True,
                )
            finally:
                conn.close()
        self.assertTrue(allowed["allowed"], allowed)

    def test_cancel_does_not_need_2b_pass(self) -> None:
        item = self._item()
        self._asset(item)
        approval_id = self._approved(item)
        job = self._job(item, approval_id, self._target())
        publish = ContentPublish(self.app_connect, environ={
            FLAG: "1", REAL_FLAG: "1", IMAGE_CHECK_FLAG: "0",
            "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED": "1",
        })
        result = publish.cancel(TENANT_A, "admin-a", job, reason="stop")
        self.assertEqual(result.get("state"), "CANCELLED")

    def test_k6_still_works_without_2b_pass(self) -> None:
        item = self._item()
        self._asset(item)
        self._approved(item)
        publish = ContentPublish(self.app_connect, environ={
            FLAG: "1", REAL_FLAG: "1", IMAGE_CHECK_FLAG: "0",
            "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED": "1",
            "PTT_META_AGENT_CONTENT_KILL_K6_ENABLED": "1",
            "PTT_META_AGENT_AUDIT_LOG_ENABLED": "1",
        })
        result = ContentKill(publish).activate(TENANT_A, "admin-a", {"scope": "tenant", "reason": "stop"})
        self.assertTrue(result.get("active") or result.get("id") or result.get("level") == "K6", result)

    def test_approved_takedown_still_works_without_2b_pass(self) -> None:
        item = self._item()
        self._asset(item)
        approval_id = self._approved(item)
        target = self._target()
        object_id = "obj2b1"
        job = self._job(item, approval_id, target, state="PUBLISHED", meta_object_id=object_id)
        graph = TakedownGraph(object_id)
        publish = ContentPublish(
            self.app_connect, environ={
                FLAG: "1", REAL_FLAG: "1", IMAGE_CHECK_FLAG: "0",
                "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED": "1",
                "PTT_META_AGENT_CONTENT_KILL_K6_ENABLED": "1",
                "PTT_META_AGENT_AUDIT_LOG_ENABLED": "1",
                "PTT_META_GRAPH_VERSION": "v21.0",
            },
            decrypt=lambda _blob: "fake-page-token",
            transport=graph,
        )
        posts = ContentPostRequests(publish, transport=graph)
        created = posts.create(TENANT_A, "editor-a", {
            "job_id": job, "action": "post_delete", "reason": "go bai",
        })
        posts.decide(TENANT_A, "approver-a", created["id"], approve=True)
        done = posts.execute(TENANT_A, "admin-a", created["id"])
        self.assertEqual(done["status"], "DONE", done)
