"""Content Agent E4 on Postgres. Throwaway DB only: name contains test, port is not 5432/5433.

Application queries use a NOSUPERUSER NOBYPASSRLS role. OCR, distortion and landing checks are fakes.
"""
from __future__ import annotations

import json
import os
import subprocess
import unittest
import uuid
from pathlib import Path
from typing import Any
from unittest import mock
from urllib.parse import urlparse

from ptt_meta.brand_kb import create_brand_kit
from ptt_meta.content_compliance import BLOCK, NEEDS_EDIT, PASS, ContentCompliance, content_compliance_gate
from ptt_meta.preflight import TrustedConfig
from tests.test_meta_agent_gd3_d3_db import _connect, _run

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2026-12-24-meta-agent-content-e4-compliance.sql"
DOWN = ROOT / "docs" / "specs" / "2026-12-24-meta-agent-content-e4-compliance.down.sql"
E3_UP = ROOT / "docs" / "specs" / "2026-12-23-meta-agent-content-e3-generation.sql"
E3_DOWN = ROOT / "docs" / "specs" / "2026-12-23-meta-agent-content-e3-generation.down.sql"
URL_ENV = "PTT_META_CONTENT_E4_TEST_DATABASE_URL"
APP = "content_e4_rls_app"
TENANT_A = "e4000000-0000-4000-8000-00000000000a"
TENANT_B = "e4000000-0000-4000-8000-00000000000b"
CLIENT_A = "e4000000-0000-4000-8000-0000000000ca"
CLIENT_A2 = "e4000000-0000-4000-8000-0000000000cc"
CLIENT_B = "e4000000-0000-4000-8000-0000000000cb"
PSQL = os.environ.get("PSQL", "/opt/homebrew/opt/postgresql@16/bin/psql")
FLAG = "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED"

TRUSTED = TrustedConfig(
    loaded=True,
    dictionary=[{"term": "cấm-xyz", "severity": "BLOCK"}],
    industry="dịch vụ",
    restricted_industries=[],
    sac_categories=[],
    client_loaded=True,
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


class FakeOcr:
    def __init__(self, text: str | None = "ảnh minh họa") -> None:
        self.text = text

    def read_text(self, asset: Any) -> str | None:
        del asset
        return self.text


class FakeDistortion:
    def distorted(self, asset: Any) -> bool | None:
        del asset
        return False


class FakeLanding:
    def __init__(self, ok: bool = True) -> None:
        self.ok = ok
        self.urls: list[str] = []

    def check(self, url: str) -> dict[str, Any]:
        self.urls.append(url)
        return {"ok": self.ok, "reason": "fake"}


def setUpModule() -> None:
    url = _require_safe_url()
    admin = _connect(url)
    try:
        _run(admin, E3_UP)
        _run(admin, UP)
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
                "meta_preflight_checks",
            ):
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
        cls.flags = mock.patch.dict(os.environ, {FLAG: "1", "PTT_META_AGENT_PREFLIGHT_ENABLED": "0"})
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

    def one(self, sql: str, args: tuple[Any, ...] = ()) -> Any:
        with self.admin.cursor() as cur:
            cur.execute(sql, args)
            return cur.fetchone()

    def checker(self, **kwargs: Any) -> ContentCompliance:
        opts = {"ocr": FakeOcr(), "distortion": FakeDistortion(), "landing": FakeLanding(), "trusted": TRUSTED}
        opts.update(kwargs)
        return ContentCompliance(self.app_connect, **opts)


class TestMigration(_Base):
    def _psql(self, user: str, path: Path, single: bool) -> subprocess.CompletedProcess[str]:
        parsed = urlparse(self.url)
        cmd = [PSQL, "-X", "-h", parsed.hostname or "127.0.0.1", "-p", str(parsed.port), "-U", user,
               "-d", parsed.path.lstrip("/"), "-v", "ON_ERROR_STOP=0", "-f", str(path)]
        if single:
            cmd.insert(-2, "-1")
        return subprocess.run(cmd, capture_output=True, text=True)

    def test_cycle_up_up_down_down_up(self) -> None:
        _run(self.admin, UP)
        _run(self.admin, UP)
        self.assertEqual(self.one("SELECT count(*) FROM schema_migrations WHERE version = 'content-e4-compliance'")[0], 1)
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM content_compliance_checks")
            cur.execute("UPDATE content_variants SET ai_disclosure_required = false")
        _run(self.admin, DOWN)
        _run(self.admin, DOWN)
        self.assertIsNone(self.one(
            "SELECT 1 FROM information_schema.columns WHERE table_name = 'content_variants' "
            "AND column_name = 'ai_disclosure_required'"
        ))
        _run(self.admin, UP)
        self.assertEqual(self.one(
            "SELECT count(*) FROM information_schema.columns WHERE table_name = 'content_variants' "
            "AND column_name = 'ai_disclosure_required'"
        )[0], 1)

    def test_e3_down_refuses_while_e4_is_applied(self) -> None:
        result = self._psql("postgres", E3_DOWN, False)
        text = (result.stderr or "") + (result.stdout or "")
        self.assertIn("content-e4-compliance", text)
        self.assertEqual(self.one(
            "SELECT count(*) FROM information_schema.columns WHERE table_name = 'content_items' AND column_name = 'brief'"
        )[0], 1)

    def test_down_outside_a_transaction_refuses_while_checks_remain(self) -> None:
        item = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute("INSERT INTO tenants (id, name) VALUES (%s, 'FAKE E4') ON CONFLICT DO NOTHING", (TENANT_A,))
            cur.execute(
                "INSERT INTO clients (id, code, name, tenant_id) VALUES (%s, 'E4A', 'FAKE E4 A', %s) ON CONFLICT DO NOTHING",
                (CLIENT_A, TENANT_A),
            )
            cur.execute(
                "INSERT INTO content_items (id, tenant_id, client_id, format, channel, status) "
                "VALUES (%s, %s, %s, 'post', 'fb_page', 'draft')",
                (item, TENANT_A, CLIENT_A),
            )
            cur.execute(
                "INSERT INTO content_compliance_checks (tenant_id, content_item_id, ruleset_version, results, verdict) "
                "VALUES (%s, %s, 'content-e4', '{}'::jsonb, 'PASS')",
                (TENANT_A, item),
            )
        owner = "content_e4_owner"
        tables = ("content_variants", "content_compliance_checks")
        with self.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (owner,))
            if cur.fetchone():
                cur.execute(f"REASSIGN OWNED BY {owner} TO postgres")
                cur.execute(f"DROP ROLE {owner}")
            cur.execute(f"CREATE ROLE {owner} LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT SELECT, UPDATE, DELETE ON schema_migrations TO {owner}")
            for table in tables:
                cur.execute(f"ALTER TABLE {table} OWNER TO {owner}")
        try:
            for user in ("postgres", owner):
                for single in (False, True):
                    result = self._psql(user, DOWN, single)
                    text = (result.stderr or "") + (result.stdout or "")
                    self.assertTrue("refusing" in text or "row-level security" in text, f"{user} single={single}: {text}")
                    self.assertEqual(self.one(
                        "SELECT count(*) FROM information_schema.columns WHERE table_name = 'content_variants' "
                        "AND column_name = 'ai_disclosure_required'"
                    )[0], 1, f"{user} single={single}")
                    self.assertGreaterEqual(self.one("SELECT count(*) FROM content_compliance_checks")[0], 1)
        finally:
            with self.admin.cursor() as cur:
                for table in tables:
                    cur.execute(f"ALTER TABLE {table} OWNER TO postgres")
                cur.execute(f"DROP OWNED BY {owner}")
                cur.execute(f"DROP ROLE {owner}")
                cur.execute("DELETE FROM content_compliance_checks WHERE content_item_id = %s", (item,))
                cur.execute("DELETE FROM content_items WHERE id = %s", (item,))


class TestCompliance(_Base):
    def setUp(self) -> None:
        _run(self.admin, E3_UP)
        _run(self.admin, UP)
        with self.admin.cursor() as cur:
            for tenant, name in ((TENANT_A, "A"), (TENANT_B, "B")):
                cur.execute("INSERT INTO tenants (id, name) VALUES (%s, %s) ON CONFLICT DO NOTHING",
                            (tenant, f"FAKE {name}"))
            for client, tenant, code in ((CLIENT_A, TENANT_A, "E4-A"), (CLIENT_A2, TENANT_A, "E4-A2"),
                                         (CLIENT_B, TENANT_B, "E4-B")):
                cur.execute(
                    "INSERT INTO clients (id, code, name, tenant_id) VALUES (%s, %s, %s, %s) ON CONFLICT DO NOTHING",
                    (client, code, f"FAKE {code}", tenant),
                )
            for table in ("content_compliance_checks", "asset_provenance", "content_assets", "content_variants",
                          "content_items", "content_calendar", "brand_kits", "kb_claims", "kb_sources",
                          "meta_preflight_dictionaries", "meta_client_preflight_config", "meta_client_context",
                          "meta_preflight_checks"):
                cur.execute(f"DELETE FROM {table} WHERE tenant_id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))

    def _item(self, *, client: str = CLIENT_A, tenant: str = TENANT_A, channel: str = "fb_page",
              fmt: str = "post", caption: str = "Bài giới thiệu.", campaign: str | None = None,
              disclosure: bool = False, level: str | None = None) -> str:
        item = str(uuid.uuid4())
        calendar = None
        with self.admin.cursor() as cur:
            if campaign is not None:
                calendar = str(uuid.uuid4())
                cur.execute(
                    "INSERT INTO content_calendar (id, tenant_id, client_id, channel, planned_at, status, campaign_ref) "
                    "VALUES (%s, %s, %s, %s, NOW(), 'planned', %s)",
                    (calendar, tenant, client, channel, campaign),
                )
            cur.execute(
                """
                INSERT INTO content_items (
                    id, tenant_id, client_id, calendar_id, format, channel, caption, status,
                    ai_disclosure_required, approval_level
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, 'draft', %s, %s)
                """,
                (item, tenant, client, calendar, fmt, channel, caption, disclosure, level),
            )
        return item

    def _asset(self, item: str, *, tenant: str = TENANT_A, origin: str = "real", mime: str = "image/jpeg",
               ratio: str = "1:1", params: dict[str, Any] | None = None, talent: str | None = None,
               variant: str | None = None) -> str:
        asset = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_assets (
                    id, tenant_id, content_item_id, variant_id, aspect_ratio, mime, bytes, storage_ref, origin
                ) VALUES (%s, %s, %s, %s, %s, %s, 1200, %s, %s)
                """,
                (asset, tenant, item, variant, ratio, mime, f"fake://{asset}", origin),
            )
            cur.execute(
                "INSERT INTO asset_provenance (tenant_id, asset_id, params, talent_release) VALUES (%s, %s, %s::jsonb, %s)",
                (tenant, asset, json.dumps(params or {}), talent),
            )
        return asset

    def test_organic_pass_does_not_block_for_missing_landing_or_targeting(self) -> None:
        item = self._item()
        before = self.one("SELECT count(*) FROM meta_preflight_checks")[0]
        view = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], PASS, view["results"])
        self.assertEqual(view["status"], "draft")
        self.assertTrue(view["schedule_allowed"])
        rules = {row["code"]: row for row in view["results"]["rules"]}
        self.assertEqual(rules["FR-10.13"]["verdict"], PASS)
        self.assertIn("không áp dụng", rules["FR-10.13"]["reason"])
        self.assertEqual(rules["FR-10.12"]["verdict"], PASS)
        self.assertEqual(self.one("SELECT status FROM content_items WHERE id = %s", (item,))[0], "draft")
        self.assertEqual(self.one("SELECT count(*) FROM meta_preflight_checks")[0], before)
        conn = self.app_connect()
        try:
            self.assertTrue(content_compliance_gate(conn, tenant_id=TENANT_A, client_id=CLIENT_A, item_id=item)["allowed"])
        finally:
            conn.close()

    def test_missing_preflight_config_is_needs_edit(self) -> None:
        item = self._item()
        view = self.checker(trusted=None).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], NEEDS_EDIT)
        self.assertFalse(view["schedule_allowed"])

    def test_block_and_needs_edit_cannot_pass_the_gate(self) -> None:
        blocked = self._item(caption="Nội dung cấm-xyz")
        view = self.checker().check_item(TENANT_A, CLIENT_A, blocked)
        self.assertEqual(view["verdict"], BLOCK)
        conn = self.app_connect()
        try:
            decision = content_compliance_gate(conn, tenant_id=TENANT_A, client_id=CLIENT_A, item_id=blocked)
        finally:
            conn.close()
        self.assertFalse(decision["allowed"])
        self.assertEqual(self.one("SELECT status FROM content_items WHERE id = %s", (blocked,))[0], "draft")

        edit = self._item(channel="ig", fmt="photo", caption="Ảnh dọc")
        self._asset(edit, ratio="9:16")
        view = self.checker().check_item(TENANT_A, CLIENT_A, edit)
        self.assertEqual(view["verdict"], NEEDS_EDIT, view["results"])
        conn = self.app_connect()
        try:
            self.assertFalse(content_compliance_gate(conn, tenant_id=TENANT_A, client_id=CLIENT_A, item_id=edit)["allowed"])
        finally:
            conn.close()

    def test_stale_result_is_not_a_pass_until_rechecked(self) -> None:
        item = self._item()
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, item)["verdict"], PASS)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Bài đã sửa', updated_at = NOW() WHERE id = %s", (item,))
        latest = self.checker().latest(TENANT_A, CLIENT_A, item)
        self.assertTrue(latest["stale"])
        self.assertFalse(latest["schedule_allowed"])
        conn = self.app_connect()
        try:
            decision = content_compliance_gate(conn, tenant_id=TENANT_A, client_id=CLIENT_A, item_id=item)
        finally:
            conn.close()
        self.assertEqual(decision["reason"], "compliance_stale")
        again = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(again["verdict"], PASS)
        self.assertTrue(again["schedule_allowed"])

    def test_ai_disclosure_turns_on_and_stays_on(self) -> None:
        item = self._item()
        self._asset(item, origin="ai_generated", params={"photorealistic": True})
        view = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertTrue(view["ai_disclosure_required"])
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM asset_provenance WHERE asset_id IN (SELECT id FROM content_assets WHERE content_item_id = %s)",
                        (item,))
            cur.execute("DELETE FROM content_assets WHERE content_item_id = %s", (item,))
        again = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertTrue(again["ai_disclosure_required"])
        self.assertEqual(self.one("SELECT ai_disclosure_required FROM content_items WHERE id = %s", (item,))[0], True)

    def test_real_estate_ai_image_without_label_is_block(self) -> None:
        item = self._item(caption="Phối cảnh dự án")
        self._asset(item, origin="ai_generated", params={"photorealistic": True, "real_estate_project": True})
        view = self.checker(ocr=FakeOcr("không có nhãn")).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], BLOCK, view["results"])
        labeled = self._item(caption="Phối cảnh dự án. Ảnh minh họa.")
        self._asset(labeled, origin="designer", params={"designer_3d": True, "real_estate_project": True})
        ok = self.checker(ocr=FakeOcr("ẢNH MINH HỌA")).check_item(TENANT_A, CLIENT_A, labeled)
        self.assertEqual(ok["verdict"], PASS, ok["results"])
        self.assertEqual(ok["approval_level"], "CA2")

    def test_housing_client_raises_approval_to_ca3(self) -> None:
        item = self._item(caption="Giới thiệu. Ảnh minh họa.")
        self._asset(item, origin="ai_generated", params={"photorealistic": True})
        trusted = TrustedConfig(
            loaded=True, dictionary=[{"term": "cấm-xyz", "severity": "BLOCK"}], industry="dịch vụ",
            restricted_industries=[], sac_categories=["HOUSING"], client_loaded=True,
        )
        view = self.checker(trusted=trusted).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], PASS, view["results"])
        self.assertEqual(view["approval_level"], "CA3")

    def test_ac36_ratios(self) -> None:
        square = self._item(channel="ig", fmt="photo")
        self._asset(square, ratio="1:1")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, square)["verdict"], PASS)
        portrait = self._item(channel="ig", fmt="photo")
        self._asset(portrait, ratio="4:5")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, portrait)["verdict"], PASS)
        tall = self._item(channel="ig", fmt="photo")
        self._asset(tall, ratio="9:16")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, tall)["verdict"], NEEDS_EDIT)
        reel = self._item(channel="ig", fmt="reel")
        self._asset(reel, origin="real", mime="video/mp4", ratio="1:1")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, reel)["verdict"], BLOCK)

    def test_real_person_without_talent_release_is_block(self) -> None:
        item = self._item()
        self._asset(item, origin="real", params={"has_real_person": True})
        view = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], BLOCK)
        released = self._item()
        self._asset(released, origin="real", params={"has_real_person": True}, talent="đã xác nhận")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, released)["verdict"], PASS)

    def test_brand_kit_of_another_client_is_not_used(self) -> None:
        kit = create_brand_kit(self.admin, tenant_id=TENANT_A, client_id=CLIENT_A2, voice="ấm")
        with self.admin.cursor() as cur:
            cur.execute("UPDATE brand_kits SET banned_terms_ref = %s WHERE id = %s", ('["riêng-a2"]', kit))
        item = self._item(caption="Bài có chữ riêng-a2")
        view = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], PASS, view["results"])
        own = create_brand_kit(self.admin, tenant_id=TENANT_A, client_id=CLIENT_A, voice="ấm")
        with self.admin.cursor() as cur:
            cur.execute("UPDATE brand_kits SET banned_terms_ref = %s WHERE id = %s", ("riêng-a2", own))
        blocked = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(blocked["verdict"], BLOCK)

    def test_unreadable_banned_ref_is_needs_edit(self) -> None:
        kit = create_brand_kit(self.admin, tenant_id=TENANT_A, client_id=CLIENT_A, voice="ấm")
        with self.admin.cursor() as cur:
            cur.execute("UPDATE brand_kits SET banned_terms_ref = %s WHERE id = %s", ('{"term":"x"}', kit))
        item = self._item()
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, item)["verdict"], NEEDS_EDIT)

    def test_landing_url_uses_the_injected_checker(self) -> None:
        item = self._item(caption="Xem https://example.invalid/du-an")
        landing = FakeLanding(ok=False)
        view = self.checker(landing=landing).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], BLOCK)
        self.assertEqual(landing.urls, ["https://example.invalid/du-an"])

    def test_app_role_cannot_read_another_tenant_item(self) -> None:
        item = self._item(client=CLIENT_B, tenant=TENANT_B)
        with self.assertRaises(Exception):
            self.checker().check_item(TENANT_A, CLIENT_B, item)


def tearDownModule() -> None:
    url = _require_safe_url()
    admin = _connect(url)
    try:
        _run(admin, UP)
        with admin.cursor() as cur:
            cur.execute("UPDATE content_variants SET ai_disclosure_required = false")
            for table in ("content_compliance_checks", "asset_provenance", "content_assets", "content_variants",
                          "content_items", "content_calendar", "brand_kits", "meta_preflight_dictionaries",
                          "meta_client_preflight_config", "meta_client_context"):
                cur.execute(f"DELETE FROM {table} WHERE tenant_id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            cur.execute("DELETE FROM clients WHERE id = ANY(%s::uuid[])", ([CLIENT_A, CLIENT_A2, CLIENT_B],))
            cur.execute("DELETE FROM tenants WHERE id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP,))
            if cur.fetchone():
                cur.execute(f"DROP OWNED BY {APP}")
                cur.execute(f"DROP ROLE {APP}")
    finally:
        admin.close()
