"""Regression checks for the E5 review fixes. Throwaway Postgres only."""
from __future__ import annotations

import base64
import io
import json
import os
import tempfile
import unittest
import uuid
from datetime import date, timedelta
from pathlib import Path
from typing import Any
from unittest import mock

from PIL import Image

from ptt_meta.asset_generation.errors import AssetError
from ptt_meta.asset_generation.service import ContentAssets
from ptt_meta.asset_generation.worker import run_once
from ptt_meta.brand_kb import add_claim, create_source
from ptt_meta.content_assets_api import dispatch_assets
from ptt_meta.content_compliance import BLOCK, NEEDS_EDIT, ContentCompliance
from ptt_meta.policy_params import load_asset_caps
from tests.test_meta_agent_content_e5_db import (
    CLIENT_A,
    CLIENT_A2,
    FLAG,
    KEY,
    TENANT_A,
    TENANT_B,
    _Base,
    _jpeg,
)
from tests.test_meta_agent_gd3_d3_db import _run

ROOT = Path(__file__).resolve().parents[1]
OLD_UP = None


def _png(width: int = 1400, height: int = 1400) -> bytes:
    image = Image.new("RGB", (width, height), (12, 24, 36))
    out = io.BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


class CommercialOnce:
    adapter = "commercial"

    def __init__(self, code: str | None = None) -> None:
        self.calls = 0
        self.code = code
        self.seen: list[dict[str, Any]] = []

    def estimate_cost(self, job: Any) -> str:
        del job
        return "1.00"

    def submit(self, job: Any) -> dict[str, Any]:
        self.calls += 1
        self.seen.append(dict(job))
        if self.code == "before":
            from ptt_meta.asset_generation.errors import BeforeSendError
            raise BeforeSendError("provider_config_incomplete")
        if self.code:
            raise AssetError(self.code)
        return {"bytes": _jpeg(), "mime": "image/jpeg", "model_or_workflow": "m"}


class TestReviewFixes(_Base):
    def _env(self, folder: str, backup_cost: str = "1.00") -> dict[str, str]:
        path = Path(folder) / "providers.json"
        path.write_text(json.dumps({"profiles": [
            {"id": "still", "adapter": "commercial", "kinds": ["still_image"], "unit_cost_usd": "1.00",
             "endpoint": "https://images.example.invalid/v1", "model": "m", "secret_env": "PTT_META_ASSET_FAKE_KEY"},
            {"id": "backup", "adapter": "commercial", "kinds": ["still_image"], "unit_cost_usd": backup_cost,
             "endpoint": "https://images.example.invalid/v1", "model": "m", "secret_env": "PTT_META_ASSET_FAKE_KEY"},
            {"id": "edit", "adapter": "commercial", "kinds": ["image_edit"], "unit_cost_usd": "1.00",
             "accepts_negative_prompt": True, "endpoint": "https://images.example.invalid/v1", "model": "m",
             "secret_env": "PTT_META_ASSET_FAKE_KEY"},
            {"id": "video", "adapter": "commercial", "kinds": ["short_video"], "unit_cost_usd": "1.00",
             "endpoint": "https://images.example.invalid/v1", "model": "m", "secret_env": "PTT_META_ASSET_FAKE_KEY"},
        ]}), encoding="utf-8")
        return {
            FLAG: "1",
            "PTT_META_ASSET_PROVIDERS_FILE": str(path),
            "PTT_META_ASSET_STORAGE_DIR": self.store_dir,
            "PTT_META_ASSET_URL_SIGNING_KEY": KEY,
        }

    def _ready(self, routing: dict[str, Any], daily: float = 5, monthly: float = 5) -> None:
        self.policy(TENANT_A, {
            "asset_generation.tenant_daily_cap_usd": daily,
            "asset_generation.tenant_monthly_cap_usd": monthly,
            "asset_generation.routing": routing,
        })

    def test_dead_worker_does_not_resend_commercial_job(self) -> None:
        item = self.item()
        self._ready({"still_image": "still"})
        with tempfile.TemporaryDirectory() as folder:
            env = self._env(folder)
            with mock.patch.dict(os.environ, env):
                job = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "studio", "idempotency_key": "dead-1",
                }, "editor")
                with self.admin.cursor() as cur:
                    cur.execute(
                        """
                        UPDATE asset_generation_jobs
                           SET status = 'leased', submitted_at = NOW(), reserved_cost = 1, reserved_at = NOW(),
                               lease_until = NOW() - interval '1 minute'
                         WHERE id = %s
                        """,
                        (job["id"],),
                    )
                fake = CommercialOnce()
                run_once(self.app_connect, adapters={"commercial": fake}, environ=env)
                run_once(self.app_connect, adapters={"commercial": fake}, environ=env)
                self.assertEqual(fake.calls, 0)
                self.assertEqual(self.one("SELECT status FROM asset_generation_jobs WHERE id = %s", (job["id"],))[0], "failed_unknown")

    def test_vendor_failure_after_send_keeps_the_cap(self) -> None:
        item = self.item()
        self._ready({"still_image": "still"}, daily=1, monthly=1)
        with tempfile.TemporaryDirectory() as folder:
            env = self._env(folder)
            with mock.patch.dict(os.environ, env):
                for code in ("vendor_failed", "response_too_large", "download_host_blocked", "timeout"):
                    with self.admin.cursor() as cur:
                        cur.execute("DELETE FROM asset_prompts WHERE tenant_id = %s", (TENANT_A,))
                        cur.execute("DELETE FROM asset_generation_jobs WHERE tenant_id = %s", (TENANT_A,))
                    self.assets().create_job(TENANT_A, CLIENT_A, item, {
                        "job_kind": "still_image", "prompt": "studio", "idempotency_key": code,
                    }, "editor")
                    fake = CommercialOnce(code)
                    if code == "timeout":
                        def raise_timeout(job: Any, fake: CommercialOnce = fake) -> dict[str, Any]:
                            fake.calls += 1
                            fake.seen.append(dict(job))
                            raise TimeoutError("vendor timed out")
                        fake.submit = raise_timeout  # type: ignore[method-assign]
                    run_once(self.app_connect, adapters={"commercial": fake}, environ=env)
                    self.assertEqual(fake.calls, 1, code)
                    self.assets().create_job(TENANT_A, CLIENT_A, item, {
                        "job_kind": "still_image", "prompt": "next", "idempotency_key": code + "-next",
                    }, "editor")
                    again = CommercialOnce()
                    run_once(self.app_connect, adapters={"commercial": again}, environ=env)
                    self.assertEqual(again.calls, 0, code)
                with self.admin.cursor() as cur:
                    cur.execute("DELETE FROM asset_prompts WHERE tenant_id = %s", (TENANT_A,))
                    cur.execute("DELETE FROM asset_generation_jobs WHERE tenant_id = %s", (TENANT_A,))
                self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "bad-json", "idempotency_key": "bad-json",
                }, "editor")
                broken = CommercialOnce()
                broken.submit = lambda job: (_ for _ in ()).throw(json.JSONDecodeError("bad", "x", 0))  # type: ignore[method-assign]
                run_once(self.app_connect, adapters={"commercial": broken}, environ=env)
                self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "next", "idempotency_key": "bad-json-next",
                }, "editor")
                nxt = CommercialOnce()
                run_once(self.app_connect, adapters={"commercial": nxt}, environ=env)
                self.assertEqual(nxt.calls, 0)

    def test_before_send_refunds_and_yesterday_reservation_counts_today(self) -> None:
        item = self.item()
        self._ready({"still_image": "still"}, daily=1, monthly=5)
        with tempfile.TemporaryDirectory() as folder:
            env = self._env(folder)
            with mock.patch.dict(os.environ, env):
                job = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "studio", "idempotency_key": "before",
                }, "editor")
                fake = CommercialOnce("before")
                run_once(self.app_connect, adapters={"commercial": fake}, environ=env)
                self.assertEqual(self.one("SELECT reserved_cost FROM asset_generation_jobs WHERE id = %s", (job["id"],))[0], 0)
                with self.admin.cursor() as cur:
                    cur.execute(
                        """
                        INSERT INTO asset_generation_jobs (
                          tenant_id, client_id, content_item_id, job_kind, provider_profile, status,
                          idempotency_key, reserved_cost, created_at, reserved_at, submitted_at
                        ) VALUES (%s, %s, %s, 'still_image', 'still', 'failed_unknown', 'yesterday', 1,
                                  NOW() - interval '1 day', NOW(), NOW())
                        """,
                        (TENANT_A, CLIENT_A, item),
                    )
                self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "today", "idempotency_key": "today",
                }, "editor")
                nxt = CommercialOnce()
                run_once(self.app_connect, adapters={"commercial": nxt}, environ=env)
                self.assertEqual(nxt.calls, 0)

    def test_import_rejects_string_false_and_review_requires_fields(self) -> None:
        item = self.item()
        with self.assertRaises(AssetError) as caught:
            self.assets().import_asset(TENANT_A, CLIENT_A, item, {
                "file_b64": base64.b64encode(_jpeg()).decode(),
                "origin": "real",
                "has_real_person": "false",
                "real_estate_project": False,
                "designer_3d": False,
            }, "editor")
        self.assertEqual(caught.exception.code, "declaration_invalid")
        saved = self.import_real(item, has_real_person=True, talent_release="đã xác nhận")
        self.assertEqual(saved["selected"], False)
        with self.assertRaises(AssetError):
            self.assets().review(TENANT_A, CLIENT_A, saved["id"], {"hands_face_ok": True}, "editor")

    def test_label_follows_project_and_never_marks_real_photos(self) -> None:
        item = self.item()
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_client_context (id, tenant_id, client_id, sac_categories, declared_by, status)
                VALUES (%s, %s, %s, '["HOUSING"]'::jsonb, 'fake', 'đã duyệt')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
        real = self.import_real(item, real_estate_project=True)
        cropped_real = self.assets().crop(TENANT_A, CLIENT_A, real["id"], {"aspect_ratio": "1:1", "channel": "fb"}, "editor")
        plain = self.import_real(item)
        cropped_plain = self.assets().crop(TENANT_A, CLIENT_A, plain["id"], {"aspect_ratio": "1:1", "channel": "fb"}, "editor")
        self.assertEqual(
            self.one("SELECT bytes FROM content_assets WHERE id = %s", (cropped_real["id"],))[0],
            self.one("SELECT bytes FROM content_assets WHERE id = %s", (cropped_plain["id"],))[0],
        )
        ai = self._ai_asset(item)
        labeled = self.assets().crop(TENANT_A, CLIENT_A, ai, {"aspect_ratio": "1:1", "channel": "fb"}, "editor")
        self.assertNotEqual(
            self.one("SELECT content_sha256 FROM content_assets WHERE id = %s", (labeled["id"],))[0],
            self.one("SELECT content_sha256 FROM content_assets WHERE id = %s", (cropped_plain["id"],))[0],
        )
        source, claim = self._claim()
        del source
        claimed = self.item()
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM meta_client_context WHERE tenant_id = %s AND client_id = %s", (TENANT_A, CLIENT_A))
            cur.execute(
                "UPDATE content_items SET claims_used = %s::jsonb WHERE id = %s",
                (json.dumps([{"kb_claim_id": claim}]), claimed),
            )
        ai2 = self._ai_asset(claimed)
        labeled2 = self.assets().crop(TENANT_A, CLIENT_A, ai2, {"aspect_ratio": "1:1", "channel": "fb"}, "editor")
        other = self.import_real(claimed)
        other_crop = self.assets().crop(TENANT_A, CLIENT_A, other["id"], {"aspect_ratio": "1:1", "channel": "fb"}, "editor")
        self.assertNotEqual(
            self.one("SELECT content_sha256 FROM content_assets WHERE id = %s", (labeled2["id"],))[0],
            self.one("SELECT content_sha256 FROM content_assets WHERE id = %s", (other_crop["id"],))[0],
        )

    def test_identifiable_flag_spreads_and_missing_checklist_is_rejected(self) -> None:
        item = self.item()
        root = self._ai_asset(item)
        cropped = self.assets().crop(TENANT_A, CLIENT_A, root, {"aspect_ratio": "1:1", "channel": "fb"}, "editor")
        self.assets().set_selected(TENANT_A, CLIENT_A, cropped["id"], True)
        self.assets().review(TENANT_A, CLIENT_A, root, {
            "hands_face_ok": True, "text_ok": True, "logo_ok": True, "figures_ok": True, "identifiable_real_person": True,
        }, "editor")
        checker = ContentCompliance(self.app_connect)
        view = checker.check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], BLOCK, view["results"])
        self.assets().review(TENANT_A, CLIENT_A, cropped["id"], {
            "hands_face_ok": True, "text_ok": True, "logo_ok": True, "figures_ok": True, "identifiable_real_person": False,
        }, "editor")
        again = checker.check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(again["verdict"], BLOCK, again["results"])

    def test_png_crop_for_facebook_keeps_png(self) -> None:
        item = self.item()
        saved = self.assets().import_asset(TENANT_A, CLIENT_A, item, {
            "file_b64": base64.b64encode(_png()).decode(),
            "origin": "real", "has_real_person": False, "real_estate_project": False, "designer_3d": False,
        }, "editor")
        cropped = self.assets().crop(TENANT_A, CLIENT_A, saved["id"], {"aspect_ratio": "1:1", "channel": "fb"}, "editor")
        row = self.one("SELECT mime, storage_ref FROM content_assets WHERE id = %s", (cropped["id"],))
        self.assertEqual(row[0], "image/png")
        self.assertTrue(str(row[1]).endswith(".png"))
        data = self.assets().store().read(row[1])
        self.assertTrue(data.startswith(b"\x89PNG"))

    def test_fallback_over_cap_is_not_called(self) -> None:
        item = self.item()
        self._ready({"still_image": {"profile": "still", "fallback": ["backup"], "fallback_tenants": [TENANT_A]}}, daily=1.5, monthly=1.5)
        with tempfile.TemporaryDirectory() as folder:
            env = self._env(folder, backup_cost="50")
            with mock.patch.dict(os.environ, env):
                self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "studio", "idempotency_key": "fb-cap",
                }, "editor")
                fake = FallbackCap()
                run_once(self.app_connect, adapters={"commercial": fake}, environ=env)
                self.assertEqual(fake.calls, 1)
                self.assertEqual(fake.costs, ["1.00"])
                self.assertEqual(self.one(
                    "SELECT status FROM asset_generation_jobs WHERE idempotency_key = 'fb-cap'",
                )[0], "blocked")

    def test_client_timezone_cannot_move_the_day(self) -> None:
        self.policy(TENANT_A, {"asset_generation.cap_timezone": "Asia/Ho_Chi_Minh"})
        self.policy(TENANT_A, {"asset_generation.cap_timezone": "Pacific/Honolulu"}, scope="client", scope_id=CLIENT_A)
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                caps = load_asset_caps(cur, TENANT_A)
        finally:
            conn.close()
        self.assertEqual(caps.get("asset_generation.cap_timezone"), "Asia/Ho_Chi_Minh")

    def test_comfy_poll_resumes_same_prompt(self) -> None:
        item = self.item()
        self.policy(TENANT_A, {
            "asset_generation.tenant_daily_cap_usd": 5,
            "asset_generation.tenant_monthly_cap_usd": 5,
            "asset_generation.routing": {"still_image": "still"},
        })
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "providers.json"
            path.write_text(json.dumps({"profiles": [
                {"id": "still", "adapter": "comfyui", "kinds": ["still_image"], "unit_cost_usd": "1",
                 "endpoint": "http://127.0.0.1:9", "workflow": "sample-still", "poll_timeout_s": 600},
            ]}), encoding="utf-8")
            env = {FLAG: "1", "PTT_META_ASSET_PROVIDERS_FILE": str(path), "PTT_META_ASSET_STORAGE_DIR": self.store_dir}
            fake = ResumeComfy()
            with mock.patch.dict(os.environ, env):
                job = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "studio", "idempotency_key": "poll-1",
                }, "editor")
                run_once(self.app_connect, adapters={"comfyui": fake}, environ=env)
                self.assertEqual(self.one("SELECT status, vendor_job_id FROM asset_generation_jobs WHERE id = %s", (job["id"],)),
                                 ("submitted", "prompt-1"))
                run_once(self.app_connect, adapters={"comfyui": fake}, environ=env)
                self.assertEqual(fake.submits, 1)
                self.assertEqual(fake.fetches, ["prompt-1", "prompt-1"])
                row = self.one("SELECT status, seed, workflow_hash FROM asset_generation_jobs WHERE id = %s", (job["id"],))
                self.assertEqual(row[0], "succeeded")
                self.assertEqual(row[2], "hash-1")
                saved = self.one("SELECT seed, workflow_hash FROM asset_provenance WHERE tenant_id = %s ORDER BY created_at DESC", (TENANT_A,))
                self.assertEqual(saved[0], row[1])
                self.assertEqual(saved[1], "hash-1")

    def test_bad_tenant_config_does_not_block_the_next_tenant(self) -> None:
        item_a = self.item()
        item_b = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                "INSERT INTO content_items (id, tenant_id, client_id, format, channel, status, caption) VALUES (%s, %s, %s, 'photo', 'fb_page', 'draft', 'B')",
                (item_b, TENANT_B, "e5000000-0000-4000-8000-0000000000cb"),
            )
        self.policy(TENANT_A, {
            "asset_generation.tenant_daily_cap_usd": 5,
            "asset_generation.tenant_monthly_cap_usd": 5,
            "asset_generation.cap_timezone": "Not/AZone",
            "asset_generation.routing": {"still_image": "still"},
        })
        self.policy(TENANT_B, {
            "asset_generation.tenant_daily_cap_usd": 5,
            "asset_generation.tenant_monthly_cap_usd": 5,
            "asset_generation.routing": {"still_image": "still"},
        })
        with tempfile.TemporaryDirectory() as folder:
            env = self._env(folder)
            with mock.patch.dict(os.environ, env):
                self.assets().create_job(TENANT_A, CLIENT_A, item_a, {
                    "job_kind": "still_image", "prompt": "a", "idempotency_key": "bad-a",
                }, "editor")
                ContentAssets(self.app_connect).create_job(TENANT_B, "e5000000-0000-4000-8000-0000000000cb", item_b, {
                    "job_kind": "still_image", "prompt": "b", "idempotency_key": "ok-b",
                }, "editor")
                fake = CommercialOnce()
                run_once(self.app_connect, adapters={"commercial": fake}, environ=env)
                self.assertGreaterEqual(fake.calls, 1)
                self.assertEqual(self.one(
                    "SELECT count(*) FROM asset_generation_jobs WHERE status = 'leased'",
                )[0], 0)

    def test_video_and_edit_inputs_are_checked(self) -> None:
        item = self.item()
        other = self.item(client=CLIENT_A2)
        foreign = self.import_real(other, client=CLIENT_A2)
        self._ready({"short_video": "video", "image_edit": "edit"})
        with tempfile.TemporaryDirectory() as folder:
            env = self._env(folder)
            with mock.patch.dict(os.environ, env):
                with self.assertRaises(AssetError):
                    self.assets().create_job(TENANT_A, CLIENT_A, item, {
                        "job_kind": "image_edit", "prompt": "edit", "idempotency_key": "edit-missing",
                    }, "editor")
                with self.assertRaises(AssetError):
                    self.assets().create_job(TENANT_A, CLIENT_A, item, {
                        "job_kind": "image_edit", "prompt": "edit", "idempotency_key": "edit-foreign",
                        "input_assets": [foreign["id"]],
                    }, "editor")
                source = self.import_real(item)
                job = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "image_edit", "prompt": "edit", "negative_prompt": "blur",
                    "idempotency_key": "edit-ok", "input_assets": [source["id"]],
                }, "editor")
                fake = EditFake()
                run_once(self.app_connect, adapters={"commercial": fake}, environ=env)
                self.assertEqual(fake.seen[0].get("negative_prompt"), "blur")
                self.assertTrue(fake.seen[0].get("input_bytes"))
                self.assertEqual(self.one("SELECT status FROM asset_generation_jobs WHERE id = %s", (job["id"],))[0], "succeeded")
                video = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "short_video", "prompt": "clip", "idempotency_key": "video-png",
                }, "editor")
                png = VideoPng()
                run_once(self.app_connect, adapters={"commercial": png}, environ=env)
                self.assertIn(self.one("SELECT status FROM asset_generation_jobs WHERE id = %s", (video["id"],))[0], {"failed", "failed_unknown"})
                self.assertEqual(self.one("SELECT count(*) FROM content_assets WHERE content_item_id = %s AND mime LIKE 'video/%%'", (item,))[0], 0)

    def test_worker_purges_expired_prompts(self) -> None:
        item = self.item()
        self._ready({"still_image": "still"})
        with tempfile.TemporaryDirectory() as folder:
            env = self._env(folder)
            with mock.patch.dict(os.environ, env):
                job = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "keep-me", "idempotency_key": "purge-1",
                }, "editor")
                fresh = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "still-valid", "idempotency_key": "purge-2",
                }, "editor")
                with self.admin.cursor() as cur:
                    cur.execute("UPDATE asset_prompts SET expires_at = NOW() - interval '1 day' WHERE job_id = %s", (job["id"],))
                    cur.execute("UPDATE asset_generation_jobs SET status = 'succeeded' WHERE id = %s", (job["id"],))
                    cur.execute("UPDATE asset_generation_jobs SET status = 'succeeded' WHERE id = %s", (fresh["id"],))
                run_once(self.app_connect, adapters={"commercial": CommercialOnce()}, environ=env)
                self.assertIsNone(self.one("SELECT prompt FROM asset_prompts WHERE job_id = %s", (job["id"],))[0])
                self.assertEqual(self.one("SELECT prompt FROM asset_prompts WHERE job_id = %s", (fresh["id"],))[0], "still-valid")

    def test_c2pa_original_and_crop(self) -> None:
        item = self.item()
        raw = _jpeg()
        payload = b"jumbc2pa"
        marked = raw[:2] + b"\xff\xeb" + (len(payload) + 2).to_bytes(2, "big") + payload + raw[2:]
        saved = self.assets().import_asset(TENANT_A, CLIENT_A, item, {
            "file_b64": base64.b64encode(marked).decode(),
            "origin": "real", "has_real_person": False, "real_estate_project": False, "designer_3d": False,
        }, "editor")
        self.assertTrue(self.one("SELECT c2pa_present FROM asset_provenance WHERE asset_id = %s", (saved["id"],))[0])
        cropped = self.assets().crop(TENANT_A, CLIENT_A, saved["id"], {"aspect_ratio": "1:1", "channel": "fb"}, "editor")
        self.assertFalse(self.one("SELECT c2pa_present FROM asset_provenance WHERE asset_id = %s", (cropped["id"],))[0])

    def test_foreign_variant_and_idempotency_are_client_scoped(self) -> None:
        item = self.item()
        other = self.item(client=CLIENT_A2)
        variant = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                "INSERT INTO content_variants (id, tenant_id, content_item_id, variant_key) VALUES (%s, %s, %s, 'hook')",
                (variant, TENANT_A, other),
            )
        with self.assertRaises(AssetError) as caught:
            self.import_real(item, variant_id=variant)
        self.assertEqual(caught.exception.code, "variant_not_found")
        self._ready({"still_image": "still"})
        with tempfile.TemporaryDirectory() as folder:
            env = self._env(folder)
            with mock.patch.dict(os.environ, env):
                first = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "a", "idempotency_key": "same",
                }, "editor")
                second = ContentAssets(self.app_connect).create_job(TENANT_A, CLIENT_A2, other, {
                    "job_kind": "still_image", "prompt": "b", "idempotency_key": "same",
                }, "editor")
                self.assertNotEqual(first["id"], second["id"])

    def test_monthly_cap_notifies_once_across_days(self) -> None:
        item = self.item()
        self._ready({"still_image": "still"}, daily=10, monthly=1)
        with self.admin.cursor() as cur:
            cur.execute(
                "INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, 'admin-e5', 'admin_tenant') ON CONFLICT DO NOTHING",
                (str(uuid.uuid4()), TENANT_A),
            )
            cur.execute(
                "INSERT INTO content_generation_costs (tenant_id, content_item_id, kind, adapter, units, cost_estimate, currency) VALUES (%s, %s, 'image', 'comfyui', 1, 1, 'USD')",
                (TENANT_A, item),
            )
        with tempfile.TemporaryDirectory() as folder:
            env = self._env(folder)
            with mock.patch.dict(os.environ, env):
                self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "a", "idempotency_key": "m1",
                }, "editor")
                run_once(self.app_connect, adapters={"commercial": CommercialOnce()}, environ=env)
                with self.admin.cursor() as cur:
                    cur.execute("UPDATE notification_outbox SET created_at = NOW() - interval '1 day' WHERE tenant_id = %s", (TENANT_A,))
                self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "b", "idempotency_key": "m2",
                }, "editor")
                run_once(self.app_connect, adapters={"commercial": CommercialOnce()}, environ=env)
                self.assertEqual(self.one(
                    "SELECT count(*) FROM notification_outbox WHERE tenant_id = %s AND dedupe_key LIKE %s",
                    (TENANT_A, "asset-cap-month:%"),
                )[0], 1)

    def test_preview_and_missing_ocr(self) -> None:
        item = self.item()
        saved = self.import_real(item)
        shown = self.assets().preview(TENANT_A, CLIENT_A, saved["id"])
        self.assertTrue(shown["file_b64"])
        self.assets().set_selected(TENANT_A, CLIENT_A, saved["id"], True)
        cropped = self.assets().crop(TENANT_A, CLIENT_A, saved["id"], {"aspect_ratio": "1:1", "channel": "fb"}, "editor")
        self.assets().set_selected(TENANT_A, CLIENT_A, cropped["id"], True)
        view = ContentCompliance(self.app_connect).check_item(TENANT_A, CLIENT_A, item)
        self.assertEqual(view["verdict"], NEEDS_EDIT, view["results"])
        codes = [row["code"] for row in view["results"]["rules"]]
        self.assertIn("FR-17.13", codes)

    def test_generated_provenance_fields(self) -> None:
        item = self.item()
        self._ready({"still_image": "still"})
        with tempfile.TemporaryDirectory() as folder:
            env = self._env(folder)
            with mock.patch.dict(os.environ, env):
                pass
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "providers.json"
            path.write_text(json.dumps({"profiles": [{
                "id": "still", "adapter": "commercial", "kinds": ["still_image"], "unit_cost_usd": "1",
                "accepts_negative_prompt": True, "endpoint": "https://images.example.invalid/v1", "model": "model-a",
                "secret_env": "PTT_META_ASSET_FAKE_KEY",
            }]}), encoding="utf-8")
            env = {FLAG: "1", "PTT_META_ASSET_PROVIDERS_FILE": str(path), "PTT_META_ASSET_STORAGE_DIR": self.store_dir}
            with mock.patch.dict(os.environ, env):
                self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "studio", "negative_prompt": "blur", "idempotency_key": "prov-2",
                }, "editor")
                fake = CommercialOnce()
                run_once(self.app_connect, adapters={"commercial": fake}, environ=env)
                row = self.one(
                    """
                    SELECT adapter, model_or_workflow, prompt_hash, negative_prompt_hash, seed, input_assets, c2pa_present
                    FROM asset_provenance WHERE tenant_id = %s ORDER BY created_at DESC
                    """,
                    (TENANT_A,),
                )
                self.assertEqual(row[0], "commercial")
                self.assertTrue(row[2])
                self.assertEqual(fake.seen[0].get("negative_prompt"), "blur")

    def test_upgrade_from_previous_e5_schema(self) -> None:
        import subprocess
        old = subprocess.check_output(
            ["git", "show", "e04243f15d7a290ef0dbeea107e6d323ab8af830:docs/specs/2026-12-25-meta-agent-content-e5-assets.sql"],
            cwd=ROOT,
        )
        with tempfile.NamedTemporaryFile("wb", suffix=".sql", delete=False) as handle:
            handle.write(old)
            path = handle.name
        try:
            with self.admin.cursor() as cur:
                cur.execute("DELETE FROM asset_reviews")
                cur.execute("DELETE FROM asset_prompts")
                cur.execute("DELETE FROM asset_generation_jobs")
                cur.execute("DELETE FROM asset_provenance WHERE asset_id IN (SELECT id FROM content_assets WHERE client_id IS NOT NULL)")
                cur.execute("DELETE FROM content_assets WHERE client_id IS NOT NULL")
            down = ROOT / "docs/specs/2026-12-25-meta-agent-content-e5-assets.down.sql"
            _run(self.admin, down)
            self.admin.commit()
            _run_file(self.admin, path)
            _run(self.admin, ROOT / "docs/specs/2026-12-25-meta-agent-content-e5-assets.sql")
            with self.admin.cursor() as cur:
                from tests.test_meta_agent_content_e5_db import _grant
                _grant(cur)
            self.assertIsNotNone(self.one(
                """
                SELECT 1 FROM information_schema.columns
                WHERE table_name = 'asset_generation_jobs' AND column_name = 'submitted_at'
                """,
            ))
        finally:
            os.unlink(path)

    def _ai_asset(self, item: str) -> str:
        asset = str(uuid.uuid4())
        key = self.assets().store().key_for(TENANT_A, CLIENT_A, "jpg")
        self.assets().store().write(key, _jpeg(1600, 1600))
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO content_assets (
                  id, tenant_id, client_id, content_item_id, aspect_ratio, mime, bytes, storage_ref, origin,
                  selected, width, height, content_sha256
                ) VALUES (%s, %s, %s, %s, '1:1', 'image/jpeg', 10, %s, 'ai_generated', false, 1600, 1600, 'sha')
                """,
                (asset, TENANT_A, CLIENT_A, item, key),
            )
            cur.execute(
                "INSERT INTO asset_provenance (tenant_id, asset_id, params) VALUES (%s, %s, %s::jsonb)",
                (TENANT_A, asset, json.dumps({"photorealistic": True})),
            )
        return asset

    def _claim(self) -> tuple[str, str]:
        today = date.today()
        source = create_source(
            self.admin, tenant_id=TENANT_A, client_id=CLIENT_A, title="FAKE", file_ref="fake://kb",
            provided_by="fake", valid_from=today - timedelta(days=1), valid_to=today + timedelta(days=30),
        )
        claim = add_claim(
            self.admin, tenant_id=TENANT_A, client_id=CLIENT_A, source_id=source, claim_type="du_an",
            text="Dự án mẫu", valid_from=today - timedelta(days=1), valid_to=today + timedelta(days=30),
        )
        with self.admin.cursor() as cur:
            cur.execute("UPDATE kb_claims SET re_project_id = %s WHERE id = %s", (str(uuid.uuid4()), claim))
        return source, claim


class FallbackCap:
    adapter = "commercial"

    def __init__(self) -> None:
        self.calls = 0
        self.costs: list[str] = []
        self.price = "1.00"

    def estimate_cost(self, job: Any) -> str:
        del job
        return self.price

    def submit(self, job: Any) -> dict[str, Any]:
        from ptt_meta.asset_generation.errors import BeforeSendError
        self.calls += 1
        self.costs.append(self.price)
        if self.calls == 1:
            self.price = "50"
            raise BeforeSendError("provider_config_incomplete")
        return {"bytes": _jpeg(), "mime": "image/jpeg", "model_or_workflow": "m"}


class ResumeComfy:
    adapter = "comfyui"

    def __init__(self) -> None:
        self.submits = 0
        self.fetches: list[str] = []

    def estimate_cost(self, job: Any) -> str:
        del job
        return "1"

    def submit(self, job: Any) -> dict[str, Any]:
        self.submits += 1
        return {"vendor_job_id": "prompt-1", "workflow_hash": "hash-1", "model_or_workflow": "sample-still@1"}

    def fetch(self, vendor_job_id: str) -> dict[str, Any]:
        from ptt_meta.asset_generation.errors import PollPending
        self.fetches.append(vendor_job_id)
        if len(self.fetches) == 1:
            raise PollPending()
        return {"bytes": _jpeg(), "mime": "image/jpeg"}


class VideoPng(CommercialOnce):
    supports_short_video = True


class EditFake:
    adapter = "commercial"
    supports_image_edit = True
    accepts_negative_prompt = True

    def __init__(self) -> None:
        self.seen: list[dict[str, Any]] = []

    def estimate_cost(self, job: Any) -> str:
        del job
        return "1"

    def submit(self, job: Any) -> dict[str, Any]:
        self.seen.append(dict(job))
        return {"bytes": _jpeg(), "mime": "image/jpeg", "model_or_workflow": "edit@1"}


class TestReviewFixesTwo(TestReviewFixes):
    def test_broken_providers_during_poll_keeps_reserved_cost(self) -> None:
        item = self.item()
        self._ready({"still_image": "still"}, daily=1, monthly=1)
        with tempfile.TemporaryDirectory() as folder:
            env = self._env(folder)
            fake = ResumeComfy()
            with mock.patch.dict(os.environ, env):
                job = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "studio", "idempotency_key": "poll-cost",
                }, "editor")
                run_once(self.app_connect, adapters={"comfyui": fake, "commercial": fake}, environ=env)
                self.assertEqual(self.one("SELECT status FROM asset_generation_jobs WHERE id = %s", (job["id"],))[0], "submitted")
                Path(env["PTT_META_ASSET_PROVIDERS_FILE"]).write_text("{", encoding="utf-8")
                with self.admin.cursor() as cur:
                    cur.execute("UPDATE asset_generation_jobs SET lease_until = NOW() - interval '1 minute' WHERE id = %s", (job["id"],))
                run_once(self.app_connect, adapters={"comfyui": fake}, environ=env)
                row = self.one("SELECT status, reserved_cost FROM asset_generation_jobs WHERE id = %s", (job["id"],))
                self.assertEqual(row[0], "submitted")
                self.assertEqual(row[1], 1)
                Path(env["PTT_META_ASSET_PROVIDERS_FILE"]).write_text(json.dumps({"profiles": [
                    {"id": "still", "adapter": "commercial", "kinds": ["still_image"], "unit_cost_usd": "1.00",
                     "endpoint": "https://images.example.invalid/v1", "model": "m", "secret_env": "PTT_META_ASSET_FAKE_KEY"},
                ]}), encoding="utf-8")
                self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "next", "idempotency_key": "poll-cost-next",
                }, "editor")
                nxt = CommercialOnce()
                run_once(self.app_connect, adapters={"commercial": nxt, "comfyui": fake}, environ=env)
                self.assertEqual(nxt.calls, 0)

    def test_transient_poll_error_keeps_submitted_and_retries_same_prompt(self) -> None:
        item = self.item()
        self.policy(TENANT_A, {
            "asset_generation.tenant_daily_cap_usd": 5,
            "asset_generation.tenant_monthly_cap_usd": 5,
            "asset_generation.routing": {"still_image": "still"},
        })
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "providers.json"
            path.write_text(json.dumps({"profiles": [
                {"id": "still", "adapter": "comfyui", "kinds": ["still_image"], "unit_cost_usd": "1",
                 "workflow": "sample-still", "poll_timeout_s": 600},
            ]}), encoding="utf-8")
            env = {FLAG: "1", "PTT_META_ASSET_PROVIDERS_FILE": str(path), "PTT_META_ASSET_STORAGE_DIR": self.store_dir}
            fake = FlakyComfy()
            with mock.patch.dict(os.environ, env):
                job = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "studio", "idempotency_key": "flaky-1",
                }, "editor")
                run_once(self.app_connect, adapters={"comfyui": fake}, environ=env)
                self.assertEqual(self.one("SELECT status, vendor_job_id FROM asset_generation_jobs WHERE id = %s", (job["id"],)),
                                 ("submitted", "prompt-1"))
                run_once(self.app_connect, adapters={"comfyui": fake}, environ=env)
                self.assertEqual(fake.submits, 1)
                self.assertEqual(fake.fetches, ["prompt-1", "prompt-1"])
                self.assertEqual(self.one("SELECT status FROM asset_generation_jobs WHERE id = %s", (job["id"],))[0], "succeeded")

    def test_late_worker_still_downloads_finished_comfy_result(self) -> None:
        item = self.item()
        self.policy(TENANT_A, {
            "asset_generation.tenant_daily_cap_usd": 5,
            "asset_generation.tenant_monthly_cap_usd": 5,
            "asset_generation.routing": {"still_image": "still"},
        })
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "providers.json"
            path.write_text(json.dumps({"profiles": [
                {"id": "still", "adapter": "comfyui", "kinds": ["still_image"], "unit_cost_usd": "1",
                 "workflow": "sample-still", "poll_timeout_s": 600},
            ]}), encoding="utf-8")
            env = {FLAG: "1", "PTT_META_ASSET_PROVIDERS_FILE": str(path), "PTT_META_ASSET_STORAGE_DIR": self.store_dir}
            fake = DoneComfy()
            with mock.patch.dict(os.environ, env):
                job = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "studio", "idempotency_key": "late-1",
                }, "editor")
                with self.admin.cursor() as cur:
                    cur.execute(
                        """
                        UPDATE asset_generation_jobs
                           SET status = 'submitted', vendor_job_id = 'prompt-late', submitted_at = NOW() - interval '11 minutes',
                               reserved_cost = 1, reserved_at = NOW() - interval '11 minutes', lease_until = NOW() - interval '1 minute'
                         WHERE id = %s
                        """,
                        (job["id"],),
                    )
                run_once(self.app_connect, adapters={"comfyui": fake}, environ=env)
                self.assertEqual(fake.fetches, ["prompt-late"])
                self.assertEqual(self.one("SELECT status FROM asset_generation_jobs WHERE id = %s", (job["id"],))[0], "succeeded")

    def test_submitted_job_is_polled_before_queued_backlog(self) -> None:
        item = self.item()
        self.policy(TENANT_A, {
            "asset_generation.tenant_daily_cap_usd": 20,
            "asset_generation.tenant_monthly_cap_usd": 20,
            "asset_generation.routing": {"still_image": "still"},
        })
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "providers.json"
            path.write_text(json.dumps({"profiles": [
                {"id": "still", "adapter": "comfyui", "kinds": ["still_image"], "unit_cost_usd": "1",
                 "workflow": "sample-still", "poll_timeout_s": 600},
            ]}), encoding="utf-8")
            env = {FLAG: "1", "PTT_META_ASSET_PROVIDERS_FILE": str(path), "PTT_META_ASSET_STORAGE_DIR": self.store_dir}
            fake = DoneComfy()
            with mock.patch.dict(os.environ, env):
                waiting = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "waiting", "idempotency_key": "wait-1",
                }, "editor")
                with self.admin.cursor() as cur:
                    cur.execute(
                        """
                        UPDATE asset_generation_jobs
                           SET status = 'submitted', vendor_job_id = 'prompt-wait', submitted_at = NOW(),
                               reserved_cost = 1, reserved_at = NOW(), lease_until = NOW() - interval '1 minute',
                               created_at = NOW() - interval '2 minutes'
                         WHERE id = %s
                        """,
                        (waiting["id"],),
                    )
                for index in range(3):
                    self.assets().create_job(TENANT_A, CLIENT_A, item, {
                        "job_kind": "still_image", "prompt": "queued", "idempotency_key": f"queued-{index}",
                    }, "editor")
                run_once(self.app_connect, adapters={"comfyui": fake}, environ=env)
                self.assertEqual(fake.fetches, ["prompt-wait"])
                self.assertEqual(self.one("SELECT status FROM asset_generation_jobs WHERE id = %s", (waiting["id"],))[0], "succeeded")
                self.assertEqual(self.one(
                    "SELECT count(*) FROM asset_generation_jobs WHERE tenant_id = %s AND status = 'queued'",
                    (TENANT_A,),
                )[0], 3)

    def test_finished_cost_counts_on_reservation_day(self) -> None:
        item = self.item()
        self._ready({"still_image": "still"}, daily=1, monthly=5)
        with tempfile.TemporaryDirectory() as folder:
            env = self._env(folder)
            with mock.patch.dict(os.environ, env):
                job = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "studio", "idempotency_key": "yday",
                }, "editor")
                with self.admin.cursor() as cur:
                    cur.execute(
                        """
                        UPDATE asset_generation_jobs
                           SET reserved_cost = 1, reserved_at = NOW() - interval '1 day', created_at = NOW() - interval '1 day'
                         WHERE id = %s
                        """,
                        (job["id"],),
                    )
                run_once(self.app_connect, adapters={"commercial": CommercialOnce()}, environ=env)
                self.assertEqual(self.one("SELECT status FROM asset_generation_jobs WHERE id = %s", (job["id"],))[0], "succeeded")
                self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "today", "idempotency_key": "today-cost",
                }, "editor")
                nxt = CommercialOnce()
                run_once(self.app_connect, adapters={"commercial": nxt}, environ=env)
                self.assertEqual(nxt.calls, 1)

    def test_fallback_before_send_refunds_and_keeps_inputs(self) -> None:
        item = self.item()
        source = self.import_real(item)
        self.policy(TENANT_A, {
            "asset_generation.tenant_daily_cap_usd": 5,
            "asset_generation.tenant_monthly_cap_usd": 5,
            "asset_generation.routing": {
                "image_edit": {"profile": "edit", "fallback": ["backup"], "fallback_tenants": [TENANT_A]},
            },
        })
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "providers.json"
            path.write_text(json.dumps({"profiles": [
                {"id": "edit", "adapter": "commercial", "kinds": ["image_edit"], "unit_cost_usd": "1",
                 "accepts_negative_prompt": True, "endpoint": "https://images.example.invalid/v1", "model": "m",
                 "secret_env": "PTT_META_ASSET_FAKE_KEY"},
                {"id": "backup", "adapter": "commercial", "kinds": ["image_edit"], "unit_cost_usd": "1",
                 "accepts_negative_prompt": True, "endpoint": "https://images.example.invalid/v1", "model": "m",
                 "secret_env": "PTT_META_ASSET_FAKE_KEY"},
            ]}), encoding="utf-8")
            env = {FLAG: "1", "PTT_META_ASSET_PROVIDERS_FILE": str(path), "PTT_META_ASSET_STORAGE_DIR": self.store_dir,
                   "PTT_META_ASSET_URL_SIGNING_KEY": KEY}
            fake = FallbackEdit()
            with mock.patch.dict(os.environ, env):
                job = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "image_edit", "prompt": "edit", "idempotency_key": "fb-inputs",
                    "input_assets": [source["id"]],
                }, "editor")
                run_once(self.app_connect, adapters={"commercial": fake}, environ=env)
                self.assertEqual(len(fake.seen), 2)
                self.assertTrue(fake.seen[1].get("input_bytes"))
                self.assertEqual(self.one("SELECT status FROM asset_generation_jobs WHERE id = %s", (job["id"],))[0], "succeeded")
            broken = FallbackCapUnset()
            with mock.patch.dict(os.environ, env):
                job2 = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "image_edit", "prompt": "edit", "idempotency_key": "fb-unset",
                    "input_assets": [source["id"]],
                }, "editor")
                run_once(self.app_connect, adapters={"commercial": broken}, environ=env)
                row = self.one("SELECT status, reserved_cost FROM asset_generation_jobs WHERE id = %s", (job2["id"],))
                self.assertIn(row[0], {"failed", "blocked"})
                self.assertEqual(row[1], 0)

    def test_comfy_workflow_binding_accepts_negative_prompt(self) -> None:
        item = self.item()
        self.policy(TENANT_A, {
            "asset_generation.tenant_daily_cap_usd": 5,
            "asset_generation.tenant_monthly_cap_usd": 5,
            "asset_generation.routing": {"still_image": "still"},
        })
        with tempfile.TemporaryDirectory() as folder:
            workflow_dir = Path(folder) / "workflows"
            workflow_dir.mkdir()
            (workflow_dir / "bound.json").write_text(json.dumps({
                "name": "bound", "version": "1",
                "bindings": {
                    "prompt": {"node": "6", "input": "text"},
                    "seed": {"node": "3", "input": "seed"},
                    "negative_prompt": {"node": "7", "input": "text"},
                },
                "workflow": {
                    "3": {"class_type": "KSampler", "inputs": {"seed": 0}},
                    "6": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
                    "7": {"class_type": "CLIPTextEncode", "inputs": {"text": ""}},
                },
            }), encoding="utf-8")
            path = Path(folder) / "providers.json"
            path.write_text(json.dumps({"profiles": [
                {"id": "still", "adapter": "comfyui", "kinds": ["still_image"], "unit_cost_usd": "1",
                 "workflow": "bound", "endpoint": "http://127.0.0.1:9"},
            ]}), encoding="utf-8")
            env = {FLAG: "1", "PTT_META_ASSET_PROVIDERS_FILE": str(path), "PTT_META_ASSET_STORAGE_DIR": self.store_dir}
            fake = BoundComfy(workflow_dir)
            with mock.patch.dict(os.environ, env):
                self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "studio", "negative_prompt": "blur",
                    "idempotency_key": "neg-bind",
                }, "editor")
                run_once(self.app_connect, adapters={"comfyui": fake}, environ=env)
                self.assertEqual(fake.seen.get("negative_prompt"), "blur")

    def test_still_image_rejects_foreign_input_assets(self) -> None:
        item = self.item()
        other = self.item(client=CLIENT_A2)
        foreign = self.import_real(other, client=CLIENT_A2)
        self._ready({"still_image": "still"})
        with tempfile.TemporaryDirectory() as folder:
            env = self._env(folder)
            with mock.patch.dict(os.environ, env):
                with self.assertRaises(AssetError):
                    self.assets().create_job(TENANT_A, CLIENT_A, item, {
                        "job_kind": "still_image", "prompt": "studio", "idempotency_key": "still-input",
                        "input_assets": [foreign["id"]],
                    }, "editor")


class FlakyComfy:
    adapter = "comfyui"

    def __init__(self) -> None:
        self.submits = 0
        self.fetches: list[str] = []

    def estimate_cost(self, job: Any) -> str:
        del job
        return "1"

    def submit(self, job: Any) -> dict[str, Any]:
        self.submits += 1
        return {"vendor_job_id": "prompt-1", "workflow_hash": "hash-1", "model_or_workflow": "sample-still@1"}

    def fetch(self, vendor_job_id: str) -> dict[str, Any]:
        from ptt_meta.asset_generation.errors import PollTransient
        self.fetches.append(vendor_job_id)
        if len(self.fetches) == 1:
            raise PollTransient()
        return {"bytes": _jpeg(), "mime": "image/jpeg"}


class DoneComfy:
    adapter = "comfyui"

    def __init__(self) -> None:
        self.fetches: list[str] = []

    def estimate_cost(self, job: Any) -> str:
        del job
        return "1"

    def submit(self, job: Any) -> dict[str, Any]:
        return {"vendor_job_id": "prompt-done", "workflow_hash": "hash-1", "model_or_workflow": "sample-still@1"}

    def fetch(self, vendor_job_id: str) -> dict[str, Any]:
        self.fetches.append(vendor_job_id)
        return {"bytes": _jpeg(), "mime": "image/jpeg"}


class BoundComfy:
    adapter = "comfyui"

    def __init__(self, workflow_dir: Path) -> None:
        self.workflow_dir = workflow_dir
        self.seen: dict[str, Any] = {}

    def estimate_cost(self, job: Any) -> str:
        del job
        return "1"

    def submit(self, job: Any) -> dict[str, Any]:
        from ptt_meta.asset_generation.comfy import ComfyAdapter
        adapter = ComfyAdapter({"workflow": "bound", "unit_cost_usd": "1", "endpoint": "http://127.0.0.1:9"},
                               transport=lambda *args: (200, b'{"prompt_id":"p"}'), workflow_dir=self.workflow_dir)
        self.seen = dict(job)
        adapter.submit(job)
        return {"vendor_job_id": "p", "workflow_hash": "h", "model_or_workflow": "bound@1"}

    def fetch(self, vendor_job_id: str) -> dict[str, Any]:
        del vendor_job_id
        return {"bytes": _jpeg(), "mime": "image/jpeg"}


class FallbackEdit:
    adapter = "commercial"
    supports_image_edit = True
    accepts_negative_prompt = True

    def __init__(self) -> None:
        self.seen: list[dict[str, Any]] = []

    def estimate_cost(self, job: Any) -> str:
        del job
        return "1"

    def submit(self, job: Any) -> dict[str, Any]:
        from ptt_meta.asset_generation.errors import BeforeSendError
        self.seen.append(dict(job))
        if len(self.seen) == 1:
            raise BeforeSendError("provider_config_incomplete")
        return {"bytes": _jpeg(), "mime": "image/jpeg", "model_or_workflow": "edit@1"}


class FallbackCapUnset:
    adapter = "commercial"
    supports_image_edit = True

    def __init__(self) -> None:
        self.calls = 0

    def estimate_cost(self, job: Any) -> str:
        del job
        self.calls += 1
        if self.calls > 1:
            raise AssetError("asset_cap_unset")
        return "1"

    def submit(self, job: Any) -> dict[str, Any]:
        from ptt_meta.asset_generation.errors import BeforeSendError
        raise BeforeSendError("provider_config_incomplete")


def _run_file(conn: Any, path: str) -> None:
    sql = Path(path).read_text(encoding="utf-8")
    with conn.cursor() as cur:
        cur.execute(sql)
    conn.commit()


class TestReviewFixesThree(TestReviewFixes):
    def test_waiting_submitted_job_does_not_block_ready_and_queued_jobs(self) -> None:
        item = self.item()
        self.policy(TENANT_A, {
            "asset_generation.tenant_daily_cap_usd": 20,
            "asset_generation.tenant_monthly_cap_usd": 20,
            "asset_generation.routing": {"still_image": "still"},
        })
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "providers.json"
            path.write_text(json.dumps({"profiles": [
                {"id": "still", "adapter": "comfyui", "kinds": ["still_image"], "unit_cost_usd": "1",
                 "workflow": "sample-still", "poll_timeout_s": 600},
            ]}), encoding="utf-8")
            env = {FLAG: "1", "PTT_META_ASSET_PROVIDERS_FILE": str(path), "PTT_META_ASSET_STORAGE_DIR": self.store_dir}
            fake = SplitComfy()
            with mock.patch.dict(os.environ, env):
                waiting = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "waiting", "idempotency_key": "fair-wait",
                }, "editor")
                ready = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "ready", "idempotency_key": "fair-ready",
                }, "editor")
                queued = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "queued", "idempotency_key": "fair-queued",
                }, "editor")
                with self.admin.cursor() as cur:
                    cur.execute(
                        """
                        UPDATE asset_generation_jobs
                           SET status = 'submitted', vendor_job_id = 'prompt-wait', submitted_at = NOW(),
                               reserved_cost = 1, reserved_at = NOW(), lease_until = NOW() - interval '1 minute',
                               updated_at = NOW() - interval '2 minutes'
                         WHERE id = %s
                        """,
                        (waiting["id"],),
                    )
                    cur.execute(
                        """
                        UPDATE asset_generation_jobs
                           SET status = 'submitted', vendor_job_id = 'prompt-ready', submitted_at = NOW(),
                               reserved_cost = 1, reserved_at = NOW(), lease_until = NOW() - interval '1 minute',
                               updated_at = NOW() - interval '1 minute'
                         WHERE id = %s
                        """,
                        (ready["id"],),
                    )
                for _ in range(4):
                    run_once(self.app_connect, adapters={"comfyui": fake}, environ=env)
                self.assertEqual(self.one("SELECT status FROM asset_generation_jobs WHERE id = %s", (ready["id"],))[0], "succeeded")
                self.assertEqual(self.one("SELECT status FROM asset_generation_jobs WHERE id = %s", (queued["id"],))[0], "succeeded")
                self.assertEqual(self.one("SELECT status FROM asset_generation_jobs WHERE id = %s", (waiting["id"],))[0], "submitted")

    def test_invalid_poll_timeout_still_fetches_submitted_job(self) -> None:
        item = self.item()
        self.policy(TENANT_A, {
            "asset_generation.tenant_daily_cap_usd": 5,
            "asset_generation.tenant_monthly_cap_usd": 5,
            "asset_generation.routing": {"still_image": "still"},
        })
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "providers.json"
            path.write_text(json.dumps({"profiles": [
                {"id": "still", "adapter": "comfyui", "kinds": ["still_image"], "unit_cost_usd": "1",
                 "workflow": "sample-still", "poll_timeout_s": "10m"},
            ]}), encoding="utf-8")
            env = {FLAG: "1", "PTT_META_ASSET_PROVIDERS_FILE": str(path), "PTT_META_ASSET_STORAGE_DIR": self.store_dir}
            fake = DoneComfy()
            with mock.patch.dict(os.environ, env):
                job = self.assets().create_job(TENANT_A, CLIENT_A, item, {
                    "job_kind": "still_image", "prompt": "studio", "idempotency_key": "bad-timeout",
                }, "editor")
                with self.admin.cursor() as cur:
                    cur.execute(
                        """
                        UPDATE asset_generation_jobs
                           SET status = 'submitted', vendor_job_id = 'prompt-done', submitted_at = NOW(),
                               reserved_cost = 1, reserved_at = NOW(), lease_until = NOW() - interval '1 minute'
                         WHERE id = %s
                        """,
                        (job["id"],),
                    )
                run_once(self.app_connect, adapters={"comfyui": fake}, environ=env)
                self.assertEqual(fake.fetches, ["prompt-done"])
                self.assertEqual(self.one("SELECT status FROM asset_generation_jobs WHERE id = %s", (job["id"],))[0], "succeeded")


class SplitComfy:
    adapter = "comfyui"

    def __init__(self) -> None:
        self.fetches: list[str] = []
        self.submits = 0

    def estimate_cost(self, job: Any) -> str:
        del job
        return "1"

    def submit(self, job: Any) -> dict[str, Any]:
        self.submits += 1
        return {"vendor_job_id": "prompt-queued", "workflow_hash": "hash-1", "model_or_workflow": "sample-still@1"}

    def fetch(self, vendor_job_id: str) -> dict[str, Any]:
        from ptt_meta.asset_generation.errors import PollPending
        self.fetches.append(vendor_job_id)
        if vendor_job_id == "prompt-wait":
            raise PollPending()
        return {"bytes": _jpeg(), "mime": "image/jpeg"}


if __name__ == "__main__":
    unittest.main()
