"""Content Agent E5 on Postgres. Throwaway DB only: name contains test, port is not 5432/5433.

Application queries use a NOSUPERUSER NOBYPASSRLS role. Adapters are fakes. No vendor network.
"""
from __future__ import annotations

import base64
import io
import json
import os
import subprocess
import tempfile
import threading
import unittest
import uuid
from pathlib import Path
from typing import Any
from unittest import mock
from urllib.parse import urlparse

from PIL import Image

from ptt_meta.asset_generation.errors import BeforeSendError
from ptt_meta.asset_generation.service import ContentAssets
from ptt_meta.asset_generation.worker import run_once
from ptt_meta.content_assets_api import dispatch_assets
from ptt_meta.content_compliance import BLOCK, NEEDS_EDIT, PASS, ContentCompliance
from tests.test_meta_agent_content_e4_db import FakeDistortion, FakeLanding, FakeOcr, TRUSTED
from tests.test_meta_agent_gd3_d3_db import _connect, _run

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2026-12-25-meta-agent-content-e5-assets.sql"
DOWN = ROOT / "docs" / "specs" / "2026-12-25-meta-agent-content-e5-assets.down.sql"
E4_UP = ROOT / "docs" / "specs" / "2026-12-24-meta-agent-content-e4-compliance.sql"
E4_DOWN = ROOT / "docs" / "specs" / "2026-12-24-meta-agent-content-e4-compliance.down.sql"
E3_UP = ROOT / "docs" / "specs" / "2026-12-23-meta-agent-content-e3-generation.sql"
URL_ENV = "PTT_META_CONTENT_E5_TEST_DATABASE_URL"
APP = "content_e5_rls_app"
TENANT_A = "e5000000-0000-4000-8000-00000000000a"
TENANT_B = "e5000000-0000-4000-8000-00000000000b"
CLIENT_A = "e5000000-0000-4000-8000-0000000000ca"
CLIENT_A2 = "e5000000-0000-4000-8000-0000000000cc"
CLIENT_B = "e5000000-0000-4000-8000-0000000000cb"
PSQL = os.environ.get("PSQL", "/opt/homebrew/opt/postgresql@16/bin/psql")
FLAG = "PTT_META_AGENT_ASSET_GENERATION_ENABLED"
KEY = "e5-test-signing-key-not-a-real-secret"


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


def _jpeg(width: int = 1400, height: int = 1400) -> bytes:
    image = Image.new("RGB", (width, height), (30, 60, 90))
    out = io.BytesIO()
    image.save(out, format="JPEG", quality=90)
    return out.getvalue()


class FakeStill:
    adapter = "comfyui"

    def __init__(self) -> None:
        self.calls = 0
        self.fail_before = False

    def estimate_cost(self, job: Any) -> str:
        del job
        return "1.00"

    def submit(self, job: Any) -> dict[str, Any]:
        self.calls += 1
        if self.fail_before:
            raise BeforeSendError("comfy_gateway_unset")
        return {"vendor_job_id": "p-" + str(job.get("id")), "workflow_hash": "abc", "model_or_workflow": "sample-still@1"}

    def fetch(self, vendor_job_id: str) -> dict[str, Any]:
        del vendor_job_id
        return {"bytes": _jpeg(), "mime": "image/jpeg"}


class _Who:
    def __init__(self, tenant: str = TENANT_A, scope: Any = "*") -> None:
        self.kind = "staff"
        self.tenant = tenant
        self.actor = "editor"
        self.client_scope = scope


def _grant(cur: Any) -> None:
    for table in (
        "content_items", "content_variants", "content_calendar", "content_assets", "asset_provenance",
        "content_generation_costs", "asset_generation_jobs", "asset_prompts", "asset_reviews", "clients",
        "tenants", "meta_policies", "notification_outbox", "tenant_role_assignments",
        "content_compliance_checks", "brand_kits", "kb_sources", "kb_claims",
        "meta_client_preflight_config", "meta_preflight_dictionaries", "meta_client_context",
    ):
        cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {table} TO {APP}")
    cur.execute(f"GRANT EXECUTE ON FUNCTION ptt_content_purge_expired_prompts() TO {APP}")


def setUpModule() -> None:
    url = _require_safe_url()
    admin = _connect(url)
    try:
        _run(admin, E3_UP)
        _run(admin, E4_UP)
        _run(admin, UP)
        with admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP,))
            if cur.fetchone():
                cur.execute(f"DROP OWNED BY {APP}")
                cur.execute(f"DROP ROLE {APP}")
            cur.execute(f"CREATE ROLE {APP} NOSUPERUSER NOBYPASSRLS NOLOGIN")
            _grant(cur)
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
        cls.store_dir = tempfile.mkdtemp(prefix="e5-assets-")
        cls.flags = mock.patch.dict(os.environ, {
            FLAG: "1",
            "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED": "1",
            "PTT_META_ASSET_STORAGE_DIR": cls.store_dir,
            "PTT_META_ASSET_URL_SIGNING_KEY": KEY,
            "PTT_META_AGENT_PREFLIGHT_ENABLED": "0",
        })
        cls.flags.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.flags.stop()
        cls.admin.close()

    def setUp(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM notification_outbox WHERE tenant_id IN (%s, %s)", (TENANT_A, TENANT_B))
            cur.execute("DELETE FROM asset_reviews WHERE tenant_id IN (%s, %s)", (TENANT_A, TENANT_B))
            cur.execute("DELETE FROM asset_prompts WHERE tenant_id IN (%s, %s)", (TENANT_A, TENANT_B))
            cur.execute("DELETE FROM asset_generation_jobs WHERE tenant_id IN (%s, %s)", (TENANT_A, TENANT_B))
            cur.execute("DELETE FROM content_generation_costs WHERE tenant_id IN (%s, %s)", (TENANT_A, TENANT_B))
            cur.execute("DELETE FROM content_compliance_checks WHERE tenant_id IN (%s, %s)", (TENANT_A, TENANT_B))
            cur.execute(
                "DELETE FROM asset_provenance WHERE asset_id IN (SELECT id FROM content_assets WHERE tenant_id IN (%s, %s) AND client_id IS NOT NULL)",
                (TENANT_A, TENANT_B),
            )
            cur.execute("DELETE FROM content_assets WHERE tenant_id IN (%s, %s) AND client_id IS NOT NULL", (TENANT_A, TENANT_B))
            cur.execute("DELETE FROM meta_policies WHERE tenant_id IN (%s, %s)", (TENANT_A, TENANT_B))
            for tenant, name in ((TENANT_A, "FAKE E5 A"), (TENANT_B, "FAKE E5 B")):
                cur.execute("INSERT INTO tenants (id, name, status) VALUES (%s, %s, 'active') ON CONFLICT DO NOTHING", (tenant, name))
            for client, code, tenant in (
                (CLIENT_A, "E5A", TENANT_A), (CLIENT_A2, "E5C", TENANT_A), (CLIENT_B, "E5B", TENANT_B),
            ):
                cur.execute(
                    "INSERT INTO clients (id, code, name, tenant_id) VALUES (%s, %s, %s, %s) ON CONFLICT DO NOTHING",
                    (client, code, code, tenant),
                )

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

    def item(self, client: str = CLIENT_A, channel: str = "fb_page", fmt: str = "photo") -> str:
        item = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_items (id, tenant_id, client_id, format, channel, status, caption)
                VALUES (%s, %s, %s, %s, %s, 'draft', 'Tin thử')
                """,
                (item, TENANT_A if client != CLIENT_B else TENANT_B, client, fmt, channel),
            )
        return item

    def policy(self, tenant: str, document: dict[str, Any], scope: str = "tenant", scope_id: str | None = None) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active)
                VALUES (%s, %s, %s, %s, 1, %s::jsonb, true)
                """,
                (str(uuid.uuid4()), tenant, scope, scope_id or tenant, json.dumps(document)),
            )

    def providers(self, folder: str) -> str:
        path = Path(folder) / "providers.json"
        path.write_text(json.dumps({"profiles": [
            {"id": "still", "adapter": "comfyui", "kinds": ["still_image"], "unit_cost_usd": "1.00",
             "endpoint": "http://127.0.0.1:9", "workflow": "sample-still"},
            {"id": "backup", "adapter": "commercial", "kinds": ["still_image"], "unit_cost_usd": "1.00",
             "endpoint": "https://images.example.invalid/v1", "model": "m", "secret_env": "PTT_META_ASSET_FAKE_KEY"},
        ]}), encoding="utf-8")
        return str(path)

    def assets(self) -> ContentAssets:
        return ContentAssets(self.app_connect)

    def import_real(self, item: str, client: str = CLIENT_A, **extra: Any) -> dict[str, Any]:
        body = {
            "file_b64": base64.b64encode(_jpeg()).decode(),
            "origin": "real",
            "has_real_person": False,
            "real_estate_project": False,
            "designer_3d": False,
        }
        body.update(extra)
        return self.assets().import_asset(TENANT_A, client, item, body, "editor")


class TestMigration(_Base):
    def _psql(self, user: str, path: Path, single: bool) -> subprocess.CompletedProcess[str]:
        parsed = urlparse(self.url)
        cmd = [PSQL, "-X", "-h", parsed.hostname or "127.0.0.1", "-p", str(parsed.port), "-U", user,
               "-d", parsed.path.lstrip("/"), "-v", "ON_ERROR_STOP=0", "-f", str(path)]
        if single:
            cmd.insert(-2, "-1")
        return subprocess.run(cmd, capture_output=True, text=True)

    def test_cycle_and_e4_down_refuses(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM asset_reviews")
            cur.execute("DELETE FROM asset_prompts")
            cur.execute("DELETE FROM asset_generation_jobs")
            cur.execute("DELETE FROM asset_provenance WHERE asset_id IN (SELECT id FROM content_assets WHERE client_id IS NOT NULL)")
            cur.execute("DELETE FROM content_assets WHERE client_id IS NOT NULL")
        _run(self.admin, UP)
        _run(self.admin, UP)
        self.assertEqual(self.one("SELECT count(*) FROM schema_migrations WHERE version = 'content-e5-assets'")[0], 1)
        refused = self._psql("postgres", E4_DOWN, False)
        text = (refused.stderr or "") + (refused.stdout or "")
        self.assertIn("content-e5-assets", text)
        _run(self.admin, DOWN)
        _run(self.admin, DOWN)
        self.assertIsNone(self.one("SELECT to_regclass('public.asset_generation_jobs')")[0])
        _run(self.admin, UP)
        with self.admin.cursor() as cur:
            _grant(cur)
        self.assertIsNotNone(self.one("SELECT to_regclass('public.asset_reviews')")[0])

    def test_down_refuses_while_data_remains(self) -> None:
        item = self.item()
        self.import_real(item)
        owner = "content_e5_owner"
        tables = ("content_assets", "asset_generation_jobs", "asset_prompts", "asset_reviews")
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
                result = self._psql(user, DOWN, False)
                text = (result.stderr or "") + (result.stdout or "")
                self.assertTrue("refusing" in text or "row-level security" in text, text)
                self.assertIsNotNone(self.one("SELECT to_regclass('public.asset_reviews')")[0])
        finally:
            with self.admin.cursor() as cur:
                for table in tables:
                    cur.execute(f"ALTER TABLE {table} OWNER TO postgres")
                cur.execute(f"DROP OWNED BY {owner}")
                cur.execute(f"DROP ROLE {owner}")
                cur.execute("DELETE FROM asset_reviews")
                cur.execute("DELETE FROM asset_prompts")
                cur.execute("DELETE FROM asset_generation_jobs")
                cur.execute("DELETE FROM asset_provenance WHERE asset_id IN (SELECT id FROM content_assets WHERE client_id IS NOT NULL)")
                cur.execute("DELETE FROM content_assets WHERE client_id IS NOT NULL")


class TestAssets(_Base):
    def test_import_select_crop_and_hide_storage(self) -> None:
        item = self.item(channel="ig")
        saved = self.import_real(item)
        self.assertFalse(saved["selected"])
        rows = self.assets().list_assets(TENANT_A, CLIENT_A, item)
        self.assertNotIn("storage_ref", json.dumps(rows))
        cropped = self.assets().crop(TENANT_A, CLIENT_A, saved["id"], {"aspect_ratio": "1:1", "channel": "ig"}, "editor")
        self.assertEqual(cropped["aspect_ratio"], "1:1")
        self.assets().set_selected(TENANT_A, CLIENT_A, cropped["id"], True)
        signed = self.assets().signed_url(TENANT_A, CLIENT_A, cropped["id"])
        self.assertTrue(signed["sig"])
        with self.assertRaises(Exception):
            self.assets().signed_url(TENANT_A, CLIENT_A, saved["id"])

    def test_ai_metadata_and_bad_magic_are_refused(self) -> None:
        item = self.item()
        marked = _jpeg() + b"trainedAlgorithmicMedia"
        with self.assertRaises(Exception) as ai:
            self.assets().import_asset(TENANT_A, CLIENT_A, item, {
                "file_b64": base64.b64encode(marked).decode(), "origin": "real",
                "has_real_person": False, "real_estate_project": False, "designer_3d": False,
            }, "editor")
        self.assertIn("ai_metadata_refused", str(ai.exception))
        with self.assertRaises(Exception):
            self.assets().import_asset(TENANT_A, CLIENT_A, item, {
                "file_b64": base64.b64encode(b"nope").decode(), "origin": "designer",
                "has_real_person": False, "real_estate_project": False, "designer_3d": False,
            }, "editor")

    def test_client_isolation_and_rls(self) -> None:
        item = self.item()
        saved = self.import_real(item)
        with self.assertRaises(Exception):
            self.assets().set_selected(TENANT_A, CLIENT_A2, saved["id"], True)
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_B,))
                cur.execute("SELECT count(*) FROM asset_generation_jobs")
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute("SELECT count(*) FROM content_assets WHERE client_id = %s", (CLIENT_A,))
                self.assertEqual(cur.fetchone()[0], 0)
        finally:
            conn.close()

    def test_flag_off_worker_and_dispatch(self) -> None:
        class Deps:
            environ = {FLAG: "0"}
            connect = None
        status, body = dispatch_assets(Deps(), _Who(), "GET", f"/content-assets/items/{uuid.uuid4()}", {"client_id": CLIENT_A}, b"")
        self.assertEqual((status, body["error"]), (404, "asset_generation_disabled"))
        with mock.patch.dict(os.environ, {FLAG: "0"}):
            self.assertEqual(run_once(self.app_connect, environ={FLAG: "0"}), 0)

    def test_cap_null_makes_zero_adapter_calls_and_import_still_works(self) -> None:
        item = self.item()
        self.import_real(item)
        self.policy(TENANT_A, {"asset_generation.routing": {"still_image": "still"}})
        with tempfile.TemporaryDirectory() as folder:
            env = {FLAG: "1", "PTT_META_ASSET_PROVIDERS_FILE": self.providers(folder),
                   "PTT_META_ASSET_STORAGE_DIR": self.store_dir, "PTT_META_ASSET_URL_SIGNING_KEY": KEY}
            with mock.patch.dict(os.environ, env):
                with self.assertRaises(Exception) as caught:
                    self.assets().create_job(TENANT_A, CLIENT_A, item, {
                        "job_kind": "still_image", "prompt": "studio", "idempotency_key": str(uuid.uuid4()),
                    }, "editor")
                self.assertIn("asset_cap_unset", str(caught.exception))
                fake = FakeStill()
                self.assertEqual(run_once(self.app_connect, adapters={"comfyui": fake}, environ=env), 0)
                self.assertEqual(fake.calls, 0)

    def test_cap_reached_notifies_once_and_client_scope_cannot_raise(self) -> None:
        item = self.item()
        self.policy(TENANT_A, {
            "asset_generation.tenant_daily_cap_usd": 1,
            "asset_generation.tenant_monthly_cap_usd": 1,
            "asset_generation.routing": {"still_image": "still"},
        })
        self.policy(TENANT_A, {
            "asset_generation.tenant_daily_cap_usd": 100,
            "asset_generation.tenant_monthly_cap_usd": 100,
        }, scope="client", scope_id=CLIENT_A)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code)
                VALUES (%s, %s, 'admin-e5', 'admin_tenant')
                ON CONFLICT DO NOTHING
                """,
                (str(uuid.uuid4()), TENANT_A),
            )
            cur.execute(
                """
                INSERT INTO content_generation_costs (tenant_id, content_item_id, kind, adapter, units, cost_estimate, currency)
                VALUES (%s, %s, 'image', 'comfyui', 1, 1, 'USD')
                """,
                (TENANT_A, item),
            )
        with tempfile.TemporaryDirectory() as folder:
            env = {FLAG: "1", "PTT_META_ASSET_PROVIDERS_FILE": self.providers(folder),
                   "PTT_META_ASSET_STORAGE_DIR": self.store_dir}
            with mock.patch.dict(os.environ, env):
                job = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "studio", "idempotency_key": "cap-1",
                }, "editor")
                fake = FakeStill()
                run_once(self.app_connect, adapters={"comfyui": fake}, environ=env)
                run_once(self.app_connect, adapters={"comfyui": fake}, environ=env)
                self.assertEqual(fake.calls, 0)
                self.assertEqual(self.one("SELECT status, error_code FROM asset_generation_jobs WHERE id = %s", (job["id"],)),
                                 ("blocked", "asset_cap_reached"))
                self.assertEqual(self.one(
                    "SELECT count(*) FROM notification_outbox WHERE tenant_id = %s AND channel = 'in_app_ops'",
                    (TENANT_A,),
                )[0], 1)

    def test_parallel_workers_do_not_exceed_cap(self) -> None:
        item = self.item()
        self.policy(TENANT_A, {
            "asset_generation.tenant_daily_cap_usd": 1,
            "asset_generation.tenant_monthly_cap_usd": 10,
            "asset_generation.routing": {"still_image": "still"},
        })
        with tempfile.TemporaryDirectory() as folder:
            env = {FLAG: "1", "PTT_META_ASSET_PROVIDERS_FILE": self.providers(folder),
                   "PTT_META_ASSET_STORAGE_DIR": self.store_dir}
            with mock.patch.dict(os.environ, env):
                self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "a", "idempotency_key": "p1",
                }, "editor")
                self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "b", "idempotency_key": "p2",
                }, "editor")
                fake = FakeStill()
                lock = threading.Lock()

                def once() -> None:
                    run_once(self.app_connect, adapters={"comfyui": fake}, environ=env)

                threads = [threading.Thread(target=once) for _ in range(2)]
                for thread in threads:
                    thread.start()
                for thread in threads:
                    thread.join()
                del lock
                self.assertLessEqual(fake.calls, 1)
                spent = self.one(
                    "SELECT COALESCE(SUM(cost_estimate),0) FROM content_generation_costs WHERE tenant_id = %s AND kind = 'image'",
                    (TENANT_A,),
                )[0]
                self.assertLessEqual(float(spent), 1.0)

    def test_worker_generates_unselected_asset_and_fallback_before_send(self) -> None:
        item = self.item()
        self.policy(TENANT_A, {
            "asset_generation.tenant_daily_cap_usd": 5,
            "asset_generation.tenant_monthly_cap_usd": 5,
            "asset_generation.routing": {
                "still_image": {"profile": "still", "fallback": ["backup"], "fallback_tenants": [TENANT_A]},
            },
        })
        with tempfile.TemporaryDirectory() as folder:
            env = {FLAG: "1", "PTT_META_ASSET_PROVIDERS_FILE": self.providers(folder),
                   "PTT_META_ASSET_STORAGE_DIR": self.store_dir}
            with mock.patch.dict(os.environ, env):
                job = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "studio", "idempotency_key": "gen-1",
                }, "editor")
                primary = FakeStill()
                primary.fail_before = True
                backup = FakeStill()
                backup.adapter = "commercial"
                run_once(self.app_connect, adapters={"comfyui": primary, "commercial": backup}, environ=env)
                self.assertEqual(primary.calls, 1)
                self.assertEqual(backup.calls, 1)
                row = self.one("SELECT status FROM asset_generation_jobs WHERE id = %s", (job["id"],))
                self.assertEqual(row[0], "succeeded")
                asset = self.one(
                    "SELECT selected, origin, content_sha256 FROM content_assets WHERE content_item_id = %s AND client_id = %s",
                    (item, CLIENT_A),
                )
                self.assertEqual(asset[0], False)
                self.assertEqual(asset[1], "ai_generated")
                self.assertTrue(asset[2])

    def test_compliance_ignores_unselected_and_requires_checklist(self) -> None:
        item = self.item(channel="ig", fmt="photo")
        saved = self.import_real(item)
        square = self.assets().crop(TENANT_A, CLIENT_A, saved["id"], {"aspect_ratio": "1:1", "channel": "ig"}, "editor")
        tall_source = self.assets().import_asset(TENANT_A, CLIENT_A, item, {
            "file_b64": base64.b64encode(_jpeg(1200, 2200)).decode(),
            "origin": "real", "has_real_person": False, "real_estate_project": False, "designer_3d": False,
        }, "editor")
        tall = self.assets().crop(TENANT_A, CLIENT_A, tall_source["id"], {"aspect_ratio": "9:16", "channel": "ig"}, "editor")
        self.assets().set_selected(TENANT_A, CLIENT_A, square["id"], True)
        checker = ContentCompliance(self.app_connect, ocr=FakeOcr(), distortion=FakeDistortion(), landing=FakeLanding(), trusted=TRUSTED)
        view = checker.check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], PASS, view["results"])
        self.assets().set_selected(TENANT_A, CLIENT_A, tall["id"], True)
        blocked = checker.check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(blocked["verdict"], NEEDS_EDIT, blocked["results"])

        ai_item = self.item()
        with self.admin.cursor() as cur:
            asset = str(uuid.uuid4())
            cur.execute(
                """
                INSERT INTO content_assets (
                  id, tenant_id, client_id, content_item_id, aspect_ratio, mime, bytes, storage_ref, origin,
                  selected, content_sha256
                ) VALUES (%s, %s, %s, %s, '1:1', 'image/jpeg', 10, 'fake', 'ai_generated', true, 'sha-ai')
                """,
                (asset, TENANT_A, CLIENT_A, ai_item),
            )
            cur.execute(
                "INSERT INTO asset_provenance (tenant_id, asset_id, params) VALUES (%s, %s, %s::jsonb)",
                (TENANT_A, asset, json.dumps({"photorealistic": True})),
            )
        missing = checker.check_item(TENANT_A, CLIENT_A, ai_item)
        self.assertEqual(missing["verdict"], NEEDS_EDIT, missing["results"])
        self.assets().review(TENANT_A, CLIENT_A, asset, {
            "hands_face_ok": True, "text_ok": True, "logo_ok": True, "figures_ok": True, "identifiable_real_person": False,
        }, "editor")
        reviewed = checker.check_item(TENANT_A, CLIENT_A, ai_item)
        self.assertNotEqual(reviewed["verdict"], BLOCK)
        rules = [row for row in reviewed["results"]["rules"] if row["code"] == "FR-17.14" and "checklist" in row["reason"]]
        self.assertEqual(rules, [])

        person = self.item()
        human = self.import_real(person, has_real_person=True)
        cropped = self.assets().crop(TENANT_A, CLIENT_A, human["id"], {"aspect_ratio": "1:1"}, "editor")
        self.assets().set_selected(TENANT_A, CLIENT_A, cropped["id"], True)
        denied = checker.check_item(TENANT_A, CLIENT_A, person)
        self.assertEqual(denied["verdict"], BLOCK, denied["results"])

    def test_review_marks_identifiable_person_and_stale(self) -> None:
        item = self.item()
        asset = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_assets (
                  id, tenant_id, client_id, content_item_id, aspect_ratio, mime, bytes, storage_ref, origin,
                  selected, content_sha256
                ) VALUES (%s, %s, %s, %s, '1:1', 'image/jpeg', 10, 'fake', 'ai_generated', true, 'sha-id')
                """,
                (asset, TENANT_A, CLIENT_A, item),
            )
            cur.execute(
                "INSERT INTO asset_provenance (tenant_id, asset_id, params) VALUES (%s, %s, %s::jsonb)",
                (TENANT_A, asset, json.dumps({"photorealistic": False, "has_real_person": True})),
            )
        checker = ContentCompliance(self.app_connect, ocr=FakeOcr(), distortion=FakeDistortion(), landing=FakeLanding(), trusted=TRUSTED)
        checker.check_item(TENANT_A, CLIENT_A, item)
        self.assets().review(TENANT_A, CLIENT_A, asset, {
            "hands_face_ok": True, "text_ok": True, "logo_ok": True, "figures_ok": True, "identifiable_real_person": True,
        }, "editor")
        latest = checker.latest(TENANT_A, CLIENT_A, item)
        self.assertTrue(latest["stale"])
        view = checker.check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], BLOCK, view["results"])


if __name__ == "__main__":
    unittest.main()
