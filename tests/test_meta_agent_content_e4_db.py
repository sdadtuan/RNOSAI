"""Content Agent E4 on Postgres. Throwaway DB only: name contains test, port is not 5432/5433.

Application queries use a NOSUPERUSER NOBYPASSRLS role. OCR, distortion and landing checks are fakes.
"""
from __future__ import annotations

import json
import os
import subprocess
import unittest
import uuid
from datetime import date, timedelta
from pathlib import Path
from typing import Any
from unittest import mock
from urllib.parse import urlparse

from ptt_meta.brand_kb import add_claim, create_brand_kit, create_source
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
INDUSTRY = "dịch vụ"
DOMAIN = "example.invalid"

TRUSTED = TrustedConfig(
    loaded=True,
    dictionary=[{"term": "cấm-xyz", "severity": "BLOCK"}],
    industry=INDUSTRY,
    restricted_industries=[],
    sac_categories=[],
    client_loaded=True,
    allowed_domains=[DOMAIN],
    allowed_locations=["VN"],
    advertiser_country="VN",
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
                "meta_preflight_checks", "meta_policies", "hub_campaign_map", "meta_entity_snapshots",
                "meta_entities",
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

    def gate(self, item: str, variant: str | None = None) -> dict[str, Any]:
        conn = self.app_connect()
        try:
            return content_compliance_gate(
                conn, tenant_id=TENANT_A, client_id=CLIENT_A, item_id=item, variant_id=variant,
            )
        finally:
            conn.close()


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
                          "meta_preflight_checks", "meta_policies", "meta_entity_snapshots"):
                cur.execute(f"DELETE FROM {table} WHERE tenant_id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            cur.execute("DELETE FROM hub_campaign_map WHERE client_id = ANY(%s::uuid[])",
                        ([CLIENT_A, CLIENT_A2, CLIENT_B],))
            for client, tenant, domain in (
                (CLIENT_A, TENANT_A, DOMAIN), (CLIENT_A2, TENANT_A, "other.invalid"), (CLIENT_B, TENANT_B, DOMAIN),
            ):
                cur.execute(
                    """
                    INSERT INTO meta_client_preflight_config (
                        id, tenant_id, client_id, industry, allowed_domains, allowed_locations,
                        declared_by, approved_by, status
                    ) VALUES (%s, %s, %s, %s, %s::jsonb, '["VN"]'::jsonb, 'fake', 'fake', 'đã duyệt')
                    """,
                    (str(uuid.uuid4()), tenant, client, INDUSTRY, json.dumps([domain])),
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

    def _item(self, *, client: str = CLIENT_A, tenant: str = TENANT_A, channel: str = "fb_page",
              fmt: str = "post", caption: str = "Bài giới thiệu.", campaign: str | None = None,
              disclosure: bool = False, level: str | None = None, hashtags: list[str] | None = None,
              brief: dict[str, Any] | None = None, claims: list[Any] | None = None) -> str:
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
                    ai_disclosure_required, approval_level, hashtags, brief, claims_used
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, 'draft', %s, %s, %s::jsonb, %s::jsonb, %s::jsonb)
                """,
                (item, tenant, client, calendar, fmt, channel, caption, disclosure, level,
                 json.dumps(hashtags or []), json.dumps(brief) if brief is not None else None,
                 json.dumps(claims or [])),
            )
        return item

    def _variant(self, item: str, *, caption: str | None = None, claims: list[Any] | None = None,
                 key: str = "b") -> str:
        variant = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_variants (id, tenant_id, content_item_id, variant_key, caption, claims_used, status)
                VALUES (%s, %s, %s, %s, %s, %s::jsonb, 'draft')
                """,
                (variant, TENANT_A, item, key, caption, json.dumps(claims or [])),
            )
        return variant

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
            cur.execute(
                """
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'content_assets' AND column_name = 'content_sha256'
                """
            )
            if cur.fetchone() and origin in {"ai_generated", "ai_edited"}:
                digest = f"e4-{asset}"
                cur.execute("UPDATE content_assets SET content_sha256 = %s WHERE id = %s", (digest, asset))
                cur.execute("SELECT client_id::text FROM content_items WHERE id = %s", (item,))
                client_id = cur.fetchone()[0]
                cur.execute("SELECT to_regclass('public.asset_reviews')")
                if cur.fetchone()[0] is not None and client_id:
                    cur.execute(
                        """
                        INSERT INTO asset_reviews (
                          tenant_id, client_id, asset_id, content_sha256, reviewed_by,
                          hands_face_ok, text_ok, logo_ok, figures_ok, identifiable_real_person, passed
                        ) VALUES (%s, %s, %s, %s, 'e4-fixture', true, true, true, true, false, true)
                        """,
                        (tenant, client_id, asset, digest),
                    )
        return asset

    def _approve_kit(self, client: str, ref: str | None, version: int = 1) -> str:
        kit = create_brand_kit(self.admin, tenant_id=TENANT_A, client_id=client, voice="ấm", version=version)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE brand_kits SET banned_terms_ref = %s, approved_at = NOW(), approved_by = 'fake' WHERE id = %s",
                (ref, kit),
            )
        return kit

    def _claim(self, client: str, *, text: str, value: float | None = None, unit: str | None = None,
               project: str | None = None, claim_type: str = "gia") -> tuple[str, str]:
        today = date.today()
        source = create_source(
            self.admin, tenant_id=TENANT_A, client_id=client, title="FAKE", file_ref="fake://kb",
            provided_by="fake", valid_from=today - timedelta(days=1), valid_to=today + timedelta(days=30),
        )
        claim = add_claim(
            self.admin, tenant_id=TENANT_A, client_id=client, source_id=source, claim_type=claim_type,
            text=text, valid_from=today - timedelta(days=1), valid_to=today + timedelta(days=30),
            value_num=value, unit=unit,
        )
        with self.admin.cursor() as cur:
            cur.execute("UPDATE kb_sources SET status = 'đã duyệt', approved_at = NOW() WHERE id = %s", (source,))
            if project:
                cur.execute("UPDATE kb_claims SET re_project_id = %s WHERE id = %s", (project, claim))
        return source, claim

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
        self.assertEqual(rules["FR-17.31"]["verdict"], PASS)
        self.assertEqual(self.one("SELECT status FROM content_items WHERE id = %s", (item,))[0], "draft")
        self.assertEqual(self.one("SELECT count(*) FROM meta_preflight_checks")[0], before)
        self.assertTrue(self.gate(item)["allowed"])

    def test_missing_preflight_config_is_needs_edit(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM meta_client_preflight_config WHERE client_id = %s", (CLIENT_A,))
        item = self._item()
        view = self.checker(trusted=None).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], NEEDS_EDIT)
        self.assertFalse(view["schedule_allowed"])

    def test_block_and_needs_edit_cannot_pass_the_gate(self) -> None:
        blocked = self._item(caption="Nội dung cấm-xyz")
        view = self.checker().check_item(TENANT_A, CLIENT_A, blocked)
        self.assertEqual(view["verdict"], BLOCK)
        self.assertFalse(self.gate(blocked)["allowed"])
        self.assertEqual(self.one("SELECT status FROM content_items WHERE id = %s", (blocked,))[0], "draft")

        edit = self._item(channel="ig", fmt="photo", caption="Ảnh dọc")
        self._asset(edit, ratio="9:16")
        view = self.checker().check_item(TENANT_A, CLIENT_A, edit)
        self.assertEqual(view["verdict"], NEEDS_EDIT, view["results"])
        self.assertFalse(self.gate(edit)["allowed"])

    def test_stale_result_is_not_a_pass_until_rechecked(self) -> None:
        item = self._item()
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, item)["verdict"], PASS)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Bài đã sửa', updated_at = NOW() WHERE id = %s", (item,))
        latest = self.checker().latest(TENANT_A, CLIENT_A, item)
        self.assertTrue(latest["stale"])
        self.assertFalse(latest["schedule_allowed"])
        self.assertEqual(self.gate(item)["reason"], "compliance_stale")
        again = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(again["verdict"], PASS)
        self.assertTrue(again["schedule_allowed"])

    def test_fingerprint_inputs_make_a_pass_stale(self) -> None:
        item = self._item()
        asset = self._asset(item)
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, item)["verdict"], PASS)
        changes = (
            ("UPDATE content_items SET claims_used = %s::jsonb WHERE id = %s",
             (json.dumps([{"kb_claim_id": str(uuid.uuid4())}]), item)),
            ("UPDATE content_items SET channel = 'ig' WHERE id = %s", (item,)),
            ("UPDATE content_items SET format = 'photo' WHERE id = %s", (item,)),
            ("UPDATE content_assets SET storage_ref = 'fake://changed' WHERE id = %s", (asset,)),
        )
        for sql, args in changes:
            with self.admin.cursor() as cur:
                cur.execute(sql, args)
            latest = self.checker().latest(TENANT_A, CLIENT_A, item)
            self.assertTrue(latest["stale"], sql)
            self.assertFalse(latest["schedule_allowed"], sql)
            self.assertEqual(self.gate(item)["reason"], "compliance_stale", sql)
            if "claims_used" in sql:
                with self.admin.cursor() as cur:
                    cur.execute("UPDATE content_items SET claims_used = '[]'::jsonb WHERE id = %s", (item,))
            self.checker().check_item(TENANT_A, CLIENT_A, item)

        calendar = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                "INSERT INTO content_calendar (id, tenant_id, client_id, channel, planned_at, status) "
                "VALUES (%s, %s, %s, 'fb_page', NOW(), 'planned')",
                (calendar, TENANT_A, CLIENT_A),
            )
            cur.execute("UPDATE content_items SET calendar_id = %s WHERE id = %s", (calendar, item))
        self.checker().check_item(TENANT_A, CLIENT_A, item)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_calendar SET planned_at = NOW() + interval '2 days' WHERE id = %s", (calendar,))
        self.assertTrue(self.checker().latest(TENANT_A, CLIENT_A, item)["stale"])
        self.assertEqual(self.gate(item)["reason"], "compliance_stale")

        self.checker().check_item(TENANT_A, CLIENT_A, item)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE meta_preflight_dictionaries SET term = 'cấm-moi' WHERE client_id = %s AND term = 'cấm-xyz'",
                (CLIENT_A,),
            )
        self.assertEqual(self.gate(item)["reason"], "compliance_stale")
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE meta_preflight_dictionaries SET term = 'cấm-xyz' WHERE client_id = %s AND term = 'cấm-moi'",
                (CLIENT_A,),
            )
        self.checker().check_item(TENANT_A, CLIENT_A, item)
        kit = self._approve_kit(CLIENT_A, INDUSTRY)
        self.checker().check_item(TENANT_A, CLIENT_A, item)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE brand_kits SET banned_terms_ref = 'ngành-khác' WHERE id = %s", (kit,))
        self.assertEqual(self.gate(item)["reason"], "compliance_stale")
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM brand_kits WHERE id = %s", (kit,))
        self.checker().check_item(TENANT_A, CLIENT_A, item)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE meta_client_context SET sac_categories = '[\"HOUSING\"]'::jsonb WHERE client_id = %s",
                (CLIENT_A,),
            )
        self.assertEqual(self.gate(item)["reason"], "compliance_stale")
        self.assertTrue(self.checker(trusted=None).latest(TENANT_A, CLIENT_A, item)["stale"])

    def test_revoked_claim_refuses_the_gate(self) -> None:
        source, claim = self._claim(CLIENT_A, text="Giá", value=1200000, unit="đồng")
        item = self._item(caption="Giá 1200000 đồng", claims=[{"kb_claim_id": claim}])
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, item)["verdict"], PASS)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE kb_sources SET status = 'thu hồi' WHERE id = %s", (source,))
        decision = self.gate(item)
        self.assertFalse(decision["allowed"])
        self.assertEqual(decision["reason"], "claim_no_longer_valid")
        latest = self.checker().latest(TENANT_A, CLIENT_A, item)
        self.assertFalse(latest["schedule_allowed"])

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
            loaded=True, dictionary=[{"term": "cấm-xyz", "severity": "BLOCK"}], industry=INDUSTRY,
            restricted_industries=[], sac_categories=["HOUSING"], client_loaded=True,
            allowed_domains=[DOMAIN], allowed_locations=["VN"], advertiser_country="VN",
        )
        view = self.checker(trusted=trusted).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], PASS, view["results"])
        self.assertEqual(view["approval_level"], "CA3")

    def test_re_project_claim_requires_the_illustration_label(self) -> None:
        project = str(uuid.uuid4())
        _source, claim = self._claim(CLIENT_A, text="Dự án mẫu", project=project, claim_type="du_an")
        item = self._item(caption="Giới thiệu dự án", claims=[{"kb_claim_id": claim}])
        self._asset(item, origin="ai_generated", params={"photorealistic": True})
        view = self.checker(ocr=FakeOcr("không có nhãn")).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], BLOCK, view["results"])
        _other_source, other = self._claim(CLIENT_A2, text="Dự án khác", project=str(uuid.uuid4()), claim_type="du_an")
        clean = self._item(caption="Giới thiệu", claims=[{"kb_claim_id": other}])
        self._asset(clean, origin="ai_generated", params={"photorealistic": True})
        other_view = self.checker(ocr=FakeOcr("không có nhãn")).check_item(TENANT_A, CLIENT_A, clean)
        labels = [row for row in other_view["results"]["rules"] if row["code"] == "FR-17.30"]
        self.assertFalse(any(row["verdict"] == BLOCK for row in labels), other_view["results"])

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

    def test_format_rules_cover_feed_carousel_stories_and_missing_assets(self) -> None:
        fb = self._item(channel="fb_page", fmt="photo")
        self._asset(fb, ratio="9:16")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, fb)["verdict"], NEEDS_EDIT)
        for ratio in ("1:1", "4:5"):
            ok = self._item(channel="fb_page", fmt="photo")
            self._asset(ok, ratio=ratio)
            self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, ok)["verdict"], PASS, ratio)
        tall_car = self._item(fmt="carousel")
        self._asset(tall_car, ratio="9:16")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, tall_car)["verdict"], NEEDS_EDIT)
        for ratio in ("1:1", "4:5"):
            car = self._item(fmt="carousel")
            self._asset(car, ratio=ratio)
            self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, car)["verdict"], PASS, ratio)
        many = self._item(fmt="carousel")
        for _ in range(21):
            self._asset(many, ratio="1:1")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, many)["verdict"], NEEDS_EDIT)
        story = self._item(fmt="story")
        self._asset(story, ratio="1:1")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, story)["verdict"], NEEDS_EDIT)
        story_ok = self._item(fmt="story")
        self._asset(story_ok, ratio="9:16")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, story_ok)["verdict"], PASS)
        reel_image = self._item(channel="ig", fmt="reel")
        self._asset(reel_image, ratio="1:1")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, reel_image)["verdict"], NEEDS_EDIT)
        for fmt in ("photo", "reel", "story"):
            empty = self._item(fmt=fmt, channel="ig" if fmt != "story" else "fb_page")
            self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, empty)["verdict"], NEEDS_EDIT, fmt)
        text = self._item(fmt="post")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, text)["verdict"], PASS)

    def test_real_person_without_talent_release_is_block(self) -> None:
        item = self._item()
        self._asset(item, origin="real", params={"has_real_person": True})
        view = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], BLOCK)
        released = self._item()
        self._asset(released, origin="real", params={"has_real_person": True}, talent="đã xác nhận")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, released)["verdict"], PASS)
        for origin in ("designer", "ai_edited"):
            missing = self._item()
            self._asset(missing, origin=origin, params={"has_real_person": True, "photorealistic": False})
            self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, missing)["verdict"], BLOCK, origin)
            kept = self._item()
            self._asset(kept, origin=origin, params={"has_real_person": True, "photorealistic": False}, talent="đã xác nhận")
            self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, kept)["verdict"], PASS, origin)

    def test_brand_kit_of_another_client_is_not_used(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_preflight_dictionaries (id, tenant_id, client_id, industry, term, severity)
                VALUES (%s, %s, %s, 'riêng-a2', 'riêng-a2', 'BLOCK')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A2),
            )
        self._approve_kit(CLIENT_A2, "riêng-a2")
        item = self._item(caption="Bài có chữ riêng-a2")
        view = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], PASS, view["results"])
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_preflight_dictionaries (id, tenant_id, client_id, industry, term, severity)
                VALUES (%s, %s, %s, %s, 'riêng-a2', 'BLOCK')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A, INDUSTRY),
            )
        self._approve_kit(CLIENT_A, INDUSTRY)
        blocked = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(blocked["verdict"], BLOCK)

    def test_banned_terms_ref_is_a_dictionary_link(self) -> None:
        item = self._item(caption="Bài giới thiệu.")
        self._approve_kit(CLIENT_A, None)
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, item)["verdict"], PASS)
        blocked = self._item(caption="Nội dung cấm-xyz")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, blocked)["verdict"], BLOCK)
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM brand_kits WHERE client_id = %s", (CLIENT_A,))
        self._approve_kit(CLIENT_A, '["cấm-xyz"]')
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, item)["verdict"], NEEDS_EDIT)
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM brand_kits WHERE client_id = %s", (CLIENT_A,))
            cur.execute(
                """
                INSERT INTO meta_preflight_dictionaries (id, tenant_id, client_id, industry, term, severity)
                VALUES (%s, %s, %s, 'chỉ-a2', 'x', 'BLOCK')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A2),
            )
        self._approve_kit(CLIENT_A, "chỉ-a2")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, item)["verdict"], NEEDS_EDIT)

    def test_unapproved_brand_kit_is_not_used(self) -> None:
        kit = create_brand_kit(self.admin, tenant_id=TENANT_A, client_id=CLIENT_A, voice="ấm", version=1)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE brand_kits SET banned_terms_ref = %s, approved_at = NOW() WHERE id = %s",
                (INDUSTRY, kit),
            )
            cur.execute(
                """
                INSERT INTO meta_preflight_dictionaries (id, tenant_id, client_id, industry, term, severity)
                VALUES (%s, %s, %s, %s, 'riêng-v1', 'BLOCK')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A, INDUSTRY),
            )
        newer = create_brand_kit(self.admin, tenant_id=TENANT_A, client_id=CLIENT_A, voice="ấm", version=2)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE brand_kits SET banned_terms_ref = NULL WHERE id = %s", (newer,))
        item = self._item(caption="Bài riêng-v1")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, item)["verdict"], BLOCK)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE brand_kits SET approved_at = NULL WHERE client_id = %s", (CLIENT_A,))
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, item)["verdict"], NEEDS_EDIT)
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM brand_kits WHERE client_id = %s", (CLIENT_A,))
        plain = self._item()
        view = self.checker().check_item(TENANT_A, CLIENT_A, plain)
        rule = next(row for row in view["results"]["rules"] if row["code"] == "FR-17.18")
        self.assertEqual(rule["verdict"], PASS)
        self.assertIn("không áp dụng", rule["reason"])

    def test_unreadable_banned_ref_is_needs_edit(self) -> None:
        self._approve_kit(CLIENT_A, '{"term":"x"}')
        item = self._item()
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, item)["verdict"], NEEDS_EDIT)

    def test_landing_url_uses_the_injected_checker(self) -> None:
        item = self._item(caption="Xem https://example.invalid/du-an")
        landing = FakeLanding(ok=False)
        view = self.checker(landing=landing).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], BLOCK)
        self.assertEqual(landing.urls, ["https://example.invalid/du-an"])
        ok = self._item(caption="Xem https://shop.example.invalid/du-an")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, ok)["verdict"], PASS)

    def test_landing_domain_and_scheme_rules(self) -> None:
        http = self._item(caption="Xem http://example.invalid/a")
        view = self.checker(landing=None).check_item(TENANT_A, CLIENT_A, http)
        self.assertEqual(view["verdict"], BLOCK, view["results"])
        brief = self._item(brief={"reference_url": "https://evil.invalid/x"})
        brief_view = self.checker().check_item(TENANT_A, CLIENT_A, brief)
        self.assertEqual(brief_view["verdict"], PASS, brief_view["results"])
        tagged = self._item(hashtags=["https://example.invalid/tag"])
        self.assertEqual(self.checker(landing=FakeLanding(ok=False)).check_item(TENANT_A, CLIENT_A, tagged)["verdict"], BLOCK)
        outside = self._item(caption="Xem https://other.invalid/du-an")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, outside)["verdict"], BLOCK)
        empty = TrustedConfig(
            loaded=True, dictionary=[{"term": "cấm-xyz", "severity": "BLOCK"}], industry=INDUSTRY,
            restricted_industries=[], sac_categories=[], client_loaded=True, allowed_domains=[],
            allowed_locations=["VN"], advertiser_country="VN",
        )
        missing = self._item(caption="Xem https://example.invalid/du-an")
        self.assertEqual(self.checker(trusted=empty).check_item(TENANT_A, CLIENT_A, missing)["verdict"], BLOCK)

    def test_restricted_industries_policy(self) -> None:
        item = self._item()
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM meta_policies WHERE tenant_id = %s", (TENANT_A,))
        unset = self.checker(trusted=None).check_item(TENANT_A, CLIENT_A, item)
        rule = next(row for row in unset["results"]["rules"] if row["code"] == "FR-10.11")
        self.assertEqual(rule["verdict"], NEEDS_EDIT)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active)
                VALUES (%s, %s, 'client', %s, 1, %s::jsonb, true)
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A, json.dumps({"content_compliance": {"restricted_industries": []}})),
            )
        self.assertEqual(self.checker(trusted=None).check_item(TENANT_A, CLIENT_A, item)["verdict"], PASS)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE meta_policies SET document = %s::jsonb WHERE tenant_id = %s AND scope_id = %s",
                (json.dumps({"content_compliance": {"restricted_industries": ["  Dịch   Vụ "]}}), TENANT_A, CLIENT_A),
            )
        raised = self.checker(trusted=None).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(raised["verdict"], PASS, raised["results"])
        self.assertEqual(raised["approval_level"], "CA3")

    def test_campaign_and_ai_share(self) -> None:
        missing = self._item(campaign="camp-missing")
        missing_view = self.checker().check_item(TENANT_A, CLIENT_A, missing)
        self.assertEqual(missing_view["verdict"], NEEDS_EDIT)
        self.assertIn("Thiếu dữ liệu chiến dịch", next(
            row["reason"] for row in missing_view["results"]["rules"] if row["code"] == "FR-10.12"
        ))
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO hub_campaign_map (client_id, hub_campaign_id, external_campaign_id, active)
                VALUES (%s, 1, 'camp-ok', true)
                """,
                (CLIENT_A,),
            )
            cur.execute(
                """
                INSERT INTO meta_entity_snapshots (id, tenant_id, external_id, body)
                VALUES (%s, %s, 'camp-ok', %s::jsonb)
                """,
                (str(uuid.uuid4()), TENANT_A,
                 json.dumps({"special_ad_categories": ["NONE"], "target_countries": ["VN"]})),
            )
        ready = self._item(campaign="camp-ok")
        ready_view = self.checker().check_item(TENANT_A, CLIENT_A, ready)
        campaign_rule = next(row for row in ready_view["results"]["rules"] if row["code"] == "FR-10.12")
        self.assertEqual(campaign_rule["verdict"], PASS, ready_view["results"])
        self.assertEqual(ready_view["verdict"], PASS, ready_view["results"])

        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM content_compliance_checks WHERE tenant_id = %s", (TENANT_A,))
            cur.execute("DELETE FROM asset_provenance WHERE tenant_id = %s", (TENANT_A,))
            cur.execute("DELETE FROM content_assets WHERE tenant_id = %s", (TENANT_A,))
            cur.execute("DELETE FROM content_items WHERE tenant_id = %s", (TENANT_A,))
            cur.execute(
                "UPDATE meta_policies SET document = %s::jsonb WHERE tenant_id = %s AND scope_id = %s",
                (json.dumps({"content_compliance": {"restricted_industries": []},
                             "ai_disclosure": {"account_label_warn_share": 0.5}}), TENANT_A, CLIENT_A),
            )
        posts = [self._item() for _ in range(4)]
        self._asset(posts[0], origin="ai_generated", params={"has_real_person": True, "photorealistic": False},
                    talent="đã xác nhận")
        one = self.checker().check_item(TENANT_A, CLIENT_A, posts[3])
        self.assertEqual(next(row["verdict"] for row in one["results"]["rules"] if row["code"] == "FR-17.31"), PASS)
        for post in posts[1:3]:
            self._asset(post, origin="ai_edited", params={"has_real_person": True, "photorealistic": False},
                        talent="đã xác nhận")
        three = self.checker().check_item(TENANT_A, CLIENT_A, posts[3])
        self.assertEqual(next(row["verdict"] for row in three["results"]["rules"] if row["code"] == "FR-17.31"), NEEDS_EDIT)
        other = self._item(client=CLIENT_A2)
        self._asset(other, origin="ai_generated", params={"has_real_person": True, "photorealistic": False},
                    talent="đã xác nhận")
        again = self.checker().check_item(TENANT_A, CLIENT_A, posts[3])
        share = next(row for row in again["results"]["rules"] if row["code"] == "FR-17.31")
        self.assertEqual(share["ratio"], 0.75)

    def test_hashtags_are_scanned(self) -> None:
        banned = self._item(hashtags=["cấm-xyz"])
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, banned)["verdict"], BLOCK)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_preflight_dictionaries (id, tenant_id, client_id, industry, term, severity)
                VALUES (%s, %s, %s, %s, 'kit-tag', 'BLOCK')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A, INDUSTRY),
            )
        self._approve_kit(CLIENT_A, INDUSTRY)
        kit = self._item(hashtags=["kit-tag"])
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, kit)["verdict"], BLOCK)
        number = self._item(hashtags=["1200000đ"])
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, number)["verdict"], BLOCK)

    def test_variants_are_checked_separately(self) -> None:
        item = self._item(channel="ig", fmt="photo", caption="Bài gốc sạch")
        self._asset(item, ratio="1:1")
        variant = self._variant(item, caption="Biến thể cấm-xyz")
        self._asset(item, ratio="1:1", variant=variant)
        view = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], PASS, view["results"])
        found = next(row for row in view["variants"] if row["variant_id"] == variant)
        self.assertEqual(found["verdict"], BLOCK)
        self.assertFalse(self.gate(item, variant)["allowed"])
        self.assertFalse(self.gate(item)["allowed"])
        self.assertEqual(self.one("SELECT status FROM content_variants WHERE id = %s", (variant,))[0], "draft")

        tall = self._item(channel="ig", fmt="photo", caption="Bài gốc")
        self._asset(tall, ratio="1:1")
        tall_variant = self._variant(tall, caption="Biến thể dọc", key="c")
        self._asset(tall, ratio="9:16", variant=tall_variant)
        tall_view = self.checker().check_item(TENANT_A, CLIENT_A, tall)
        self.assertEqual(tall_view["verdict"], PASS, tall_view["results"])
        self.assertEqual(next(row["verdict"] for row in tall_view["variants"] if row["variant_id"] == tall_variant), NEEDS_EDIT)

        parent = self._item(caption="Bài gốc")
        bad = self._variant(parent, caption="Biến thể 999999 đồng")
        claim_view = self.checker().check_item(TENANT_A, CLIENT_A, parent)
        self.assertEqual(claim_view["verdict"], PASS, claim_view["results"])
        self.assertEqual(next(row["verdict"] for row in claim_view["variants"] if row["variant_id"] == bad), BLOCK)
        self.assertEqual(self.one("SELECT claim_verdict FROM content_variants WHERE id = %s", (bad,))[0], BLOCK)

        disclosed = self._item(caption="Bài gốc")
        ai_variant = self._variant(disclosed, key="ai")
        self._asset(disclosed, origin="ai_generated", params={"photorealistic": True}, variant=ai_variant)
        ai_view = self.checker().check_item(TENANT_A, CLIENT_A, disclosed)
        self.assertFalse(ai_view["ai_disclosure_required"])
        self.assertTrue(self.one("SELECT ai_disclosure_required FROM content_variants WHERE id = %s", (ai_variant,))[0])

    def _fresh(self, item: str) -> None:
        view = self.checker(trusted=None).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], PASS, view["results"])
        self.assertTrue(self.gate(item)["allowed"])

    def _assert_stale_without_write(self, item: str) -> None:
        before = self.one("SELECT count(*) FROM content_compliance_checks WHERE content_item_id = %s", (item,))[0]
        checked = self.one("SELECT claim_checked_at FROM content_items WHERE id = %s", (item,))[0]
        decision = self.gate(item)
        self.assertFalse(decision["allowed"], decision)
        self.assertEqual(decision["reason"], "compliance_stale")
        latest = self.checker(trusted=None).latest(TENANT_A, CLIENT_A, item)
        self.assertTrue(latest["stale"])
        self.assertFalse(latest["schedule_allowed"])
        self.assertEqual(self.one("SELECT count(*) FROM content_compliance_checks WHERE content_item_id = %s", (item,))[0], before)
        self.assertEqual(self.one("SELECT claim_checked_at FROM content_items WHERE id = %s", (item,))[0], checked)

    def test_gate_goes_stale_when_review_inputs_change(self) -> None:
        item = self._item(caption="Bài giới thiệu kit-moi")
        self._approve_kit(CLIENT_A, "kit-rieng")
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_preflight_dictionaries (id, tenant_id, client_id, industry, term, severity)
                VALUES (%s, %s, %s, 'kit-rieng', 'không-khớp', 'WARN')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
        self._fresh(item)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_preflight_dictionaries (id, tenant_id, client_id, industry, term, severity)
                VALUES (%s, %s, %s, 'kit-rieng', 'kit-moi', 'BLOCK')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
        self._assert_stale_without_write(item)

        locations = self._item()
        self._fresh(locations)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE meta_client_preflight_config SET allowed_locations = '[\"TH\"]'::jsonb WHERE client_id = %s",
                (CLIENT_A,),
            )
        self._assert_stale_without_write(locations)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE meta_client_preflight_config SET allowed_locations = '[\"VN\"]'::jsonb WHERE client_id = %s",
                (CLIENT_A,),
            )

        country = self._item()
        self._fresh(country)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE meta_client_context SET advertiser_country = 'US' WHERE client_id = %s", (CLIENT_A,))
        self._assert_stale_without_write(country)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE meta_client_context SET advertiser_country = 'VN' WHERE client_id = %s", (CLIENT_A,))

        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO hub_campaign_map (client_id, hub_campaign_id, external_campaign_id, active)
                VALUES (%s, 11, 'camp-stale', true)
                """,
                (CLIENT_A,),
            )
            cur.execute(
                """
                INSERT INTO meta_entity_snapshots (id, tenant_id, external_id, body)
                VALUES (%s, %s, 'camp-stale', %s::jsonb)
                """,
                (str(uuid.uuid4()), TENANT_A, json.dumps({"special_ad_categories": ["NONE"], "target_countries": ["VN"]})),
            )
        campaign = self._item(campaign="camp-stale")
        self._fresh(campaign)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_entity_snapshots (id, tenant_id, external_id, body, captured_at)
                VALUES (%s, %s, 'camp-stale', %s::jsonb, NOW() + interval '1 minute')
                """,
                (str(uuid.uuid4()), TENANT_A, json.dumps({"special_ad_categories": ["NONE"], "target_countries": ["US"]})),
            )
        self._assert_stale_without_write(campaign)

        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO hub_campaign_map (client_id, hub_campaign_id, external_campaign_id, active)
                VALUES (%s, 14, 'camp-map', true)
                """,
                (CLIENT_A,),
            )
            cur.execute(
                """
                INSERT INTO meta_entity_snapshots (id, tenant_id, external_id, body)
                VALUES (%s, %s, 'camp-map', %s::jsonb)
                """,
                (str(uuid.uuid4()), TENANT_A, json.dumps({"special_ad_categories": ["NONE"], "target_countries": ["VN"]})),
            )
        mapped = self._item(campaign="camp-map")
        self._fresh(mapped)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE hub_campaign_map SET active = false WHERE client_id = %s AND external_campaign_id = 'camp-map'",
                (CLIENT_A,),
            )
        self._assert_stale_without_write(mapped)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE hub_campaign_map SET active = true WHERE client_id = %s AND external_campaign_id = 'camp-map'",
                (CLIENT_A,),
            )

        adset_item = self._item(campaign="camp-map")
        self._fresh(adset_item)
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_calendar SET adset_ref = 'adset-stale' WHERE id = (SELECT calendar_id FROM content_items WHERE id = %s)",
                (adset_item,),
            )
        self._assert_stale_without_write(adset_item)

        project = str(uuid.uuid4())
        _source, claim = self._claim(CLIENT_A, text="Dự án mẫu", project=project, claim_type="du_an")
        projected = self._item(caption="Giới thiệu dự án. Ảnh minh họa.", claims=[{"kb_claim_id": claim}])
        self._asset(projected, origin="ai_generated", params={"photorealistic": True})
        view = self.checker(trusted=None, ocr=FakeOcr("ẢNH MINH HỌA")).check_item(TENANT_A, CLIENT_A, projected)
        self.assertEqual(view["verdict"], PASS, view["results"])
        with self.admin.cursor() as cur:
            cur.execute("UPDATE kb_claims SET re_project_id = NULL WHERE id = %s", (claim,))
        self._assert_stale_without_write(projected)

        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM brand_kits WHERE client_id = %s", (CLIENT_A,))
        plain = self._item()
        self._fresh(plain)
        create_brand_kit(self.admin, tenant_id=TENANT_A, client_id=CLIENT_A, voice="ấm")
        self._assert_stale_without_write(plain)

        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM brand_kits WHERE client_id = %s", (CLIENT_A,))
            cur.execute(
                "UPDATE meta_policies SET document = %s::jsonb WHERE tenant_id = %s AND scope_id = %s",
                (json.dumps({"content_compliance": {"restricted_industries": []},
                             "ai_disclosure": {"account_label_warn_share": 0.5}}), TENANT_A, CLIENT_A),
            )
        share_item = self._item()
        with self.admin.cursor() as cur:
            cur.execute(
                "DELETE FROM content_compliance_checks WHERE content_item_id <> %s AND tenant_id = %s",
                (share_item, TENANT_A),
            )
            cur.execute("DELETE FROM content_items WHERE tenant_id = %s AND id <> %s", (TENANT_A, share_item))
        self._fresh(share_item)
        other = self._item()
        self._asset(other, origin="ai_generated", params={"has_real_person": True, "photorealistic": False},
                    talent="đã xác nhận")
        third = self._item()
        self._asset(third, origin="ai_edited", params={"has_real_person": True, "photorealistic": False},
                    talent="đã xác nhận")
        fourth = self._item()
        self._asset(fourth, origin="ai_generated", params={"identifiable_real_person": True, "photorealistic": False},
                    talent="đã xác nhận")
        self._assert_stale_without_write(share_item)

    def test_claims_are_reverified_and_borrowed_variant_claims_are_kept(self) -> None:
        item = self._item()
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, item)["verdict"], PASS)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE content_items
                SET hashtags = '["999999 đồng"]'::jsonb, claim_checked_at = NOW(), updated_at = NOW() - interval '1 minute'
                WHERE id = %s
                """,
                (item,),
            )
        blocked = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(blocked["verdict"], BLOCK, blocked["results"])

        parent = self._item(caption="Bài gốc")
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET script = 'Kịch bản sạch' WHERE id = %s", (parent,))
        variant = self._variant(parent, caption="Biến thể sạch")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, parent)["verdict"], PASS)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET script = 'Giá 999999 đồng', updated_at = NOW() WHERE id = %s", (parent,))
            cur.execute(
                "UPDATE content_variants SET claim_verdict = 'PASS', claim_checked_at = NOW(), updated_at = NOW() - interval '1 minute' WHERE id = %s",
                (variant,),
            )
        again = self.checker().check_item(TENANT_A, CLIENT_A, parent)
        self.assertEqual(again["verdict"], BLOCK, again["results"])
        self.assertEqual(next(row["verdict"] for row in again["variants"] if row["variant_id"] == variant), BLOCK)

        source, claim = self._claim(CLIENT_A, text="Giá", value=1200000, unit="đồng")
        priced = self._item(caption="Giá 1200000 đồng", claims=[{"kb_claim_id": claim}])
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, priced)["verdict"], PASS)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE kb_sources SET status = 'thu hồi' WHERE id = %s", (source,))
            cur.execute(
                "UPDATE content_items SET claim_verdict = 'PASS', claim_checked_at = NOW(), updated_at = NOW() - interval '1 minute' WHERE id = %s",
                (priced,),
            )
        expired = self.checker().check_item(TENANT_A, CLIENT_A, priced)
        self.assertEqual(expired["verdict"], NEEDS_EDIT, expired["results"])
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_items SET caption = 'Bài đã sửa', hashtags = '[]'::jsonb, updated_at = NOW() WHERE id = %s",
                        (item,))
        fixed = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(fixed["verdict"], PASS, fixed["results"])
        self.assertFalse(fixed["stale"])
        self.assertTrue(self.gate(item)["allowed"])

        project = str(uuid.uuid4())
        _src, project_claim = self._claim(CLIENT_A, text="Dự án mẫu", project=project, claim_type="du_an")
        borrowed = self._item(caption="Giới thiệu dự án", claims=[{"kb_claim_id": project_claim}])
        borrowed_variant = self._variant(borrowed, caption=None)
        self._asset(borrowed, origin="ai_generated", params={"photorealistic": True}, variant=borrowed_variant)
        borrowed_view = self.checker(ocr=FakeOcr("không có nhãn")).check_item(TENANT_A, CLIENT_A, borrowed)
        found = next(row for row in borrowed_view["variants"] if row["variant_id"] == borrowed_variant)
        self.assertEqual(found["verdict"], BLOCK, borrowed_view)
        self.assertEqual(self.one("SELECT claims_used FROM content_variants WHERE id = %s", (borrowed_variant,))[0], [])

    def test_instagram_carousel_requires_jpeg_under_8mb(self) -> None:
        png = self._item(channel="ig", fmt="carousel")
        asset = self._asset(png, mime="image/png", ratio="1:1")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, png)["verdict"], NEEDS_EDIT)
        big = self._item(channel="ig", fmt="carousel")
        big_asset = self._asset(big, mime="image/jpeg", ratio="1:1")
        with self.admin.cursor() as cur:
            cur.execute("UPDATE content_assets SET bytes = %s WHERE id = %s", (8 * 1024 * 1024 + 1, big_asset))
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, big)["verdict"], NEEDS_EDIT)
        ok = self._item(channel="ig", fmt="carousel")
        self._asset(ok, mime="image/jpeg", ratio="1:1")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, ok)["verdict"], PASS)
        facebook = self._item(channel="fb_page", fmt="carousel")
        self._asset(facebook, mime="image/png", ratio="1:1")
        self.assertEqual(self.checker().check_item(TENANT_A, CLIENT_A, facebook)["verdict"], PASS)
        del asset

    def test_geo_block_is_not_downgraded_when_sac_reason_mentions_missing(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE meta_client_context SET sac_categories = '[\"HOUSING\"]'::jsonb WHERE client_id = %s",
                (CLIENT_A,),
            )
            cur.execute(
                """
                INSERT INTO hub_campaign_map (client_id, hub_campaign_id, external_campaign_id, active)
                VALUES (%s, 12, 'camp-geo', true)
                """,
                (CLIENT_A,),
            )
            cur.execute(
                """
                INSERT INTO meta_entity_snapshots (id, tenant_id, external_id, body)
                VALUES (%s, %s, 'camp-geo', %s::jsonb)
                """,
                (str(uuid.uuid4()), TENANT_A,
                 json.dumps({"special_ad_categories": ["HOUSING"], "target_countries": ["US"]})),
            )
        item = self._item(campaign="camp-geo", caption="Giới thiệu. Ảnh minh họa.")
        view = self.checker().check_item(TENANT_A, CLIENT_A, item)
        rule = next(row for row in view["results"]["rules"] if row["code"] == "FR-10.12")
        self.assertEqual(rule["verdict"], BLOCK, view["results"])
        self.assertIn("địa lý", rule["reason"])
        missing = self._item(campaign="camp-absent")
        missing_view = self.checker().check_item(TENANT_A, CLIENT_A, missing)
        missing_rule = next(row for row in missing_view["results"]["rules"] if row["code"] == "FR-10.12")
        self.assertEqual(missing_rule["verdict"], NEEDS_EDIT)

    def test_broken_landing_url_is_block_not_an_exception(self) -> None:
        item = self._item(caption="Xem https://[abc và https://example.invalid/ok")
        view = self.checker().check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], BLOCK, view["results"])
        reasons = [row["reason"] for row in view["results"]["rules"] if row["code"] == "FR-10.13"]
        self.assertTrue(any("URL" in reason or "landing" in reason.lower() or "hỏng" in reason for reason in reasons))

    def test_variant_approval_keeps_the_highest_level_and_foreign_adset_is_ignored(self) -> None:
        item = self._item(caption="Bài gốc. Ảnh minh họa.")
        high = self._variant(item, caption="Biến thể dự án. Ảnh minh họa.", key="high")
        self._asset(item, origin="ai_generated", params={"photorealistic": True, "real_estate_project": True}, variant=high)
        low = self._variant(item, caption="Biến thể thường", key="low")
        view = self.checker(ocr=FakeOcr("ẢNH MINH HỌA")).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["approval_level"], "CA2", view)
        self.assertEqual(self.one("SELECT approval_level FROM content_items WHERE id = %s", (item,))[0], "CA2")
        del low

        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO hub_campaign_map (client_id, hub_campaign_id, external_campaign_id, active)
                VALUES (%s, 13, 'camp-own', true)
                """,
                (CLIENT_A,),
            )
            cur.execute(
                """
                INSERT INTO meta_entity_snapshots (id, tenant_id, external_id, body)
                VALUES (%s, %s, 'camp-own', %s::jsonb)
                """,
                (str(uuid.uuid4()), TENANT_A, json.dumps({"special_ad_categories": ["NONE"], "target_countries": ["VN"]})),
            )
            cur.execute(
                """
                INSERT INTO meta_entity_snapshots (id, tenant_id, external_id, body, captured_at)
                VALUES (%s, %s, 'adset-foreign', %s::jsonb, NOW() + interval '1 minute')
                """,
                (str(uuid.uuid4()), TENANT_A, json.dumps({
                    "special_ad_categories": ["NONE"], "target_countries": ["US"], "parent_campaign_id": "camp-other",
                })),
            )
        owned = self._item(campaign="camp-own")
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE content_calendar SET adset_ref = 'adset-foreign' WHERE id = (SELECT calendar_id FROM content_items WHERE id = %s)",
                (owned,),
            )
        owned_view = self.checker().check_item(TENANT_A, CLIENT_A, owned)
        rule = next(row for row in owned_view["results"]["rules"] if row["code"] == "FR-10.12")
        self.assertEqual(rule["verdict"], PASS, owned_view["results"])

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
                          "content_items", "content_calendar", "brand_kits", "kb_claims", "kb_sources",
                          "meta_preflight_dictionaries", "meta_client_preflight_config", "meta_client_context",
                          "meta_policies", "meta_entity_snapshots"):
                cur.execute(f"DELETE FROM {table} WHERE tenant_id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            cur.execute("DELETE FROM hub_campaign_map WHERE client_id = ANY(%s::uuid[])",
                        ([CLIENT_A, CLIENT_A2, CLIENT_B],))
            cur.execute("DELETE FROM clients WHERE id = ANY(%s::uuid[])", ([CLIENT_A, CLIENT_A2, CLIENT_B],))
            cur.execute("DELETE FROM tenants WHERE id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP,))
            if cur.fetchone():
                cur.execute(f"DROP OWNED BY {APP}")
                cur.execute(f"DROP ROLE {APP}")
    finally:
        admin.close()
