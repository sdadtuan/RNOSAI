"""Content Agent E3 live Anthropic transport. Mock only. No real API and no production database.

API cases go through dispatch_content, and the tenant flag cases go through cr_api.dispatch.
Outbound hosts are blocked by tests.meta_agent_net_guard.
Postgres cases run only when PTT_META_CONTENT_LIVE_LLM_TEST_DATABASE_URL is a throwaway database
whose name contains test and whose port is not 5432 or 5433.
"""
from __future__ import annotations

import io
import json
import logging
import os
import re
import unittest
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from unittest import mock
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse

from tests.meta_agent_net_guard import OutboundNetworkBlocked, block_outbound_network
from tests.test_meta_agent_gd3_d3_db import _connect, _run

ROOT = Path(__file__).resolve().parents[1]
URL_ENV = "PTT_META_CONTENT_LIVE_LLM_TEST_DATABASE_URL"
LIVE_FLAG = "PTT_META_AGENT_CONTENT_LLM_LIVE_ENABLED"
FAKE_KEY = "test-anthropic-key-not-real"
TENANT_A = "c1a00000-0000-4000-8000-00000000000a"
TENANT_B = "c1a00000-0000-4000-8000-00000000000b"
CLIENT_A = "c1a00000-0000-4000-8000-0000000000ca"
CLIENT_B = "c1a00000-0000-4000-8000-0000000000cb"
PLATFORM = "c1a00000-0000-4000-8000-0000000000d0"
APP_ROLE = "rnosai_meta_app"
PSQL = os.environ.get("PSQL", "/opt/homebrew/opt/postgresql@16/bin/psql")

BASE_FLAGS = {
    "PTT_META_AGENT_CONTENT_GENERATION_ENABLED": "1",
    "PTT_META_AGENT_LLM_ENABLED": "1",
    "PTT_META_AGENT_BRAND_KB_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED": "1",
    "PTT_META_AGENT_CONTENT_PLANNING_ENABLED": "1",
    "PTT_META_AGENT_LLM_PROVIDER_ANTHROPIC_ENABLED": "1",
}

CAPTION_JSON = {
    "caption": "Căn hộ sáng, gần công viên.",
    "hashtags": ["#nha"],
    "cta": "Tìm hiểu thêm",
    "claims_used": [],
}
REELS_JSON = {
    "hook": "Mở cửa căn hộ sáng",
    "scenes": [{"visual": "phòng khách", "voiceover": "Không gian sáng", "on_screen": "Căn hộ sáng"}],
    "audio": "nhạc nền",
    "audio_rights": "original",
    "cta": "Tìm hiểu thêm",
    "duration_seconds": "ba mươi",
    "claims_used": [],
}
VARIANT_JSON = {
    "variant_variable": "hook",
    "caption": "Mở cửa và bước vào căn hộ sáng.",
    "cta": "Tìm hiểu thêm",
    "hook": "Mở cửa",
    "claims_used": [],
}

SCHEMA_FILES = (
    "docs/specs/2026-07-17-postgresql-ddl-v1.sql",
    "docs/specs/2026-12-15-meta-agent-tenant.sql",
    "docs/specs/2026-12-15-meta-agent-tenant-notnull.sql",
    "docs/specs/2026-12-15-meta-agent-tenant-rbac.sql",
    "docs/specs/2026-12-15-meta-agent-brand-kb.sql",
    "docs/specs/2026-12-15-meta-agent-sac.sql",
    "docs/specs/2026-12-15-meta-agent-gd2-llm.sql",
    "docs/specs/2027-01-04-meta-agent-feature-flags.sql",
    "docs/specs/2026-12-22-meta-agent-content-gd1-schema.sql",
    "docs/specs/2026-12-22-meta-agent-content-e2-planning.sql",
    "docs/specs/2026-12-23-meta-agent-content-e3-generation.sql",
)


class _Who:
    kind = "staff"
    tenant = TENANT_A
    actor = "editor"
    client_scope = "*"


class _Deps:
    def __init__(self, connect: Any, environ: dict[str, str]) -> None:
        self.connect = connect
        self.environ = environ


class _FakeResponse:
    def __init__(self, payload: dict[str, Any], status: int = 200) -> None:
        self.status = status
        self._raw = json.dumps(payload).encode("utf-8")

    def read(self) -> bytes:
        return self._raw

    def getcode(self) -> int:
        return self.status

    def __enter__(self) -> "_FakeResponse":
        return self

    def __exit__(self, *args: Any) -> None:
        return None


def _anthropic_ok(text: str, *, stop_reason: str = "end_turn", thinking: bool = False,
                 usage: dict[str, Any] | None = None) -> dict[str, Any]:
    content: list[dict[str, Any]] = []
    if thinking:
        content.append({"type": "thinking", "thinking": "", "signature": "sig"})
    content.append({"type": "text", "text": text})
    return {
        "id": "msg_fake",
        "type": "message",
        "role": "assistant",
        "model": "claude-sonnet-5-5",
        "stop_reason": stop_reason,
        "content": content,
        "usage": usage or {"input_tokens": 21, "output_tokens": 9},
    }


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


class TestLiveTransportUnit(unittest.TestCase):
    def setUp(self) -> None:
        self.guard = block_outbound_network()
        self.guard.__enter__()
        self.env = mock.patch.dict(
            os.environ,
            {
                LIVE_FLAG: "1",
                "ANTHROPIC_API_KEY": FAKE_KEY,
                "PTT_META_AGENT_LLM_ENABLED": "1",
                "PTT_META_AGENT_LLM_PROVIDER_ANTHROPIC_ENABLED": "1",
            },
            clear=False,
        )
        self.env.start()

    def tearDown(self) -> None:
        self.env.stop()
        self.guard.__exit__(None, None, None)

    def test_flag_defaults_off_and_stays_out_of_the_content_catalog(self) -> None:
        from ptt_meta.agent_flags import CONTENT_CATALOG, content_llm_live_enabled

        self.assertNotIn(LIVE_FLAG, tuple(flag.name for flag in CONTENT_CATALOG))
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(LIVE_FLAG, None)
            self.assertFalse(content_llm_live_enabled())
        catalog = (ROOT / "services/ptt-crm-api/src/feature-flags/feature-flag-catalog.ts").read_text(encoding="utf-8")
        self.assertIn(LIVE_FLAG, catalog)
        doc = (ROOT / "docs/meta-agent-flags.md").read_text(encoding="utf-8")
        self.assertIn(LIVE_FLAG, doc)

    def test_flag_off_does_not_open_a_socket(self) -> None:
        from ptt_meta.content_llm_transport import content_llm_transport

        os.environ[LIVE_FLAG] = "0"
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("network")) as opened:
            reply = content_llm_transport({"model": "claude-sonnet-5-5", "prompt": "xin chao", "max_tokens": 16})
        self.assertEqual(reply, {"ok": False, "reason": "live_transport_disabled"})
        self.assertEqual(opened.call_count, 0)

    def test_missing_key_does_not_open_a_socket(self) -> None:
        from ptt_meta.content_llm_transport import content_llm_transport

        os.environ.pop("ANTHROPIC_API_KEY", None)
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("network")) as opened:
            reply = content_llm_transport({"model": "claude-sonnet-5-5", "prompt": "xin chao", "max_tokens": 16})
        self.assertEqual(reply["ok"], False)
        self.assertEqual(reply["reason"], "anthropic_api_key_missing")
        self.assertEqual(opened.call_count, 0)

    def test_success_sends_model_prompt_max_tokens_and_returns_gateway_fields(self) -> None:
        from ptt_meta.content_llm_transport import content_llm_transport

        captured: dict[str, Any] = {}

        def fake_open(req: Any, timeout: Any = None) -> _FakeResponse:
            captured["url"] = req.full_url
            captured["timeout"] = timeout
            captured["headers"] = {key.lower(): value for key, value in req.header_items()}
            captured["body"] = json.loads(req.data.decode("utf-8"))
            return _FakeResponse(_anthropic_ok("ban nhap"))

        with mock.patch("urllib.request.urlopen", side_effect=fake_open):
            reply = content_llm_transport({
                "model": "claude-sonnet-5-5",
                "prompt": "viet caption",
                "purpose": "primary",
                "max_tokens": 40,
            })
        self.assertEqual(captured["url"], "https://api.anthropic.com/v1/messages")
        self.assertGreater(float(captured["timeout"]), 0)
        self.assertEqual(captured["body"]["model"], "claude-sonnet-5-5")
        self.assertEqual(captured["body"]["max_tokens"], 40)
        self.assertEqual(captured["body"]["messages"], [{"role": "user", "content": "viet caption"}])
        self.assertEqual(captured["body"]["thinking"], {"type": "between_tools"})
        self.assertEqual(captured["body"]["output_config"], {"effort": "low"})
        self.assertNotEqual(captured["body"].get("thinking"), {"type": "disabled"})
        self.assertEqual(captured["headers"]["x-api-key"], FAKE_KEY)
        self.assertTrue(captured["headers"]["anthropic-version"])
        self.assertEqual(reply["ok"], True)
        self.assertEqual(reply["text"], "ban nhap")
        self.assertEqual(reply["input_tokens"], 21)
        self.assertEqual(reply["output_tokens"], 9)

    def test_http_errors_timeout_and_truncation_fail_closed(self) -> None:
        from ptt_meta.content_llm_transport import content_llm_transport

        request = {"model": "claude-sonnet-5-5", "prompt": "viet", "max_tokens": 8}

        def http_error(code: int) -> HTTPError:
            return HTTPError("https://api.anthropic.com/v1/messages", code, "err", hdrs=None, fp=io.BytesIO(b"{}"))

        cases = (
            (http_error(401), "anthropic_unauthorized"),
            (http_error(429), "anthropic_rate_limited"),
            (http_error(503), "anthropic_unavailable"),
            (URLError("timed out"), "anthropic_timeout"),
        )
        for error, reason in cases:
            with mock.patch("urllib.request.urlopen", side_effect=error):
                reply = content_llm_transport(request)
            self.assertEqual(reply["ok"], False, reason)
            self.assertEqual(reply["reason"], reason)
            self.assertNotIn(FAKE_KEY, str(reply))

        with mock.patch("urllib.request.urlopen", return_value=_FakeResponse(
            _anthropic_ok("cut", stop_reason="max_tokens", thinking=True)
        )):
            truncated = content_llm_transport(request)
        self.assertEqual(truncated["ok"], False)
        self.assertEqual(truncated["reason"], "response_truncated")

        with mock.patch("urllib.request.urlopen", return_value=_FakeResponse(_anthropic_ok("ban nhap", thinking=True))):
            thought = content_llm_transport(request)
        self.assertEqual(thought["ok"], True)
        self.assertEqual(thought["text"], "ban nhap")

        with mock.patch("urllib.request.urlopen", return_value=_FakeResponse(
            _anthropic_ok("ban nhap", usage={"input_tokens": "nope", "output_tokens": 4})
        )):
            bad_usage = content_llm_transport(request)
        self.assertEqual(bad_usage, {"ok": False, "reason": "llm_error"})

    def test_logs_omit_key_prompt_and_model_text(self) -> None:
        from ptt_meta.content_llm_transport import content_llm_transport

        secret_prompt = "email khach@example.com va khoa " + FAKE_KEY
        stream = io.StringIO()
        handler = logging.StreamHandler(stream)
        logger = logging.getLogger("ptt_meta.content_llm_transport")
        logger.addHandler(handler)
        logger.setLevel(logging.DEBUG)
        try:
            with mock.patch("urllib.request.urlopen", return_value=_FakeResponse(_anthropic_ok("noi dung khach"))):
                content_llm_transport({"model": "claude-sonnet-5-5", "prompt": secret_prompt, "max_tokens": 8})
            with mock.patch("urllib.request.urlopen", side_effect=HTTPError(
                "https://api.anthropic.com/v1/messages", 401, "no", hdrs=None, fp=io.BytesIO(b"secret-body")
            )):
                content_llm_transport({"model": "claude-sonnet-5-5", "prompt": secret_prompt, "max_tokens": 8})
        finally:
            logger.removeHandler(handler)
        logged = stream.getvalue()
        self.assertNotIn(FAKE_KEY, logged)
        self.assertNotIn("khach@example.com", logged)
        self.assertNotIn("noi dung khach", logged)
        self.assertNotIn("secret-body", logged)

    def test_other_gateway_calls_still_use_the_disabled_default_transport(self) -> None:
        from ptt_meta.llm_gateway import complete, default_transport

        os.environ["PTT_META_AGENT_LLM_ENABLED"] = "1"
        self.assertEqual(default_transport({})["reason"], "live_transport_disabled")
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("network")):
            denied = complete(
                task="report",
                prompt="Co 3 leads.",
                facts={"numbers": [{"type": "count", "value": 3, "ref": "leads"}]},
                gates={"preflight": "PASS", "pin": "unpinned", "sac": "PASS", "needs_approval": False, "over_cap": False},
                _test_ledger={"spent": {
                    "platform_day": 0, "platform_month": 0, "tenant_day": 0, "tenant_month": 0,
                }, "rows": []},
                input_tokens=20,
                output_tokens_estimate=8,
            )
        self.assertEqual(denied["reason"], "live_transport_disabled")
        source = (ROOT / "ptt_meta" / "llm_gateway.py").read_text(encoding="utf-8")
        self.assertNotIn("urlopen", source)
        self.assertNotIn("anthropic.com", source)

    def test_net_guard_blocks_a_real_anthropic_call(self) -> None:
        from ptt_meta.content_llm_transport import content_llm_transport

        import urllib.request

        reply = content_llm_transport({"model": "claude-sonnet-5-5", "prompt": "viet", "max_tokens": 8})
        self.assertEqual(reply["ok"], False)
        self.assertNotEqual(reply.get("text"), "viet")
        with self.assertRaises(OutboundNetworkBlocked):
            urllib.request.urlopen("https://api.anthropic.com/v1/messages")


def _apply_schema(url: str) -> None:
    import subprocess

    parsed = urlparse(url)
    base = [PSQL, "-X", "-v", "ON_ERROR_STOP=1", "-h", parsed.hostname or "127.0.0.1",
            "-p", str(parsed.port), "-U", parsed.username or "postgres", "-d", parsed.path.lstrip("/")]
    env = os.environ.copy()
    if parsed.password:
        env["PGPASSWORD"] = parsed.password
    for relative in SCHEMA_FILES:
        path = ROOT / relative
        cmd = list(base)
        if relative.endswith("tenant.sql") or relative.endswith("tenant-notnull.sql"):
            cmd.extend(["-c", f"SELECT set_config('app.default_tenant_id', '{PLATFORM}', false)"])
        cmd.extend(["-f", str(path)])
        if "content-" in relative:
            cmd.insert(-2, "-1")
        subprocess.run(cmd, check=True, capture_output=True, text=True, env=env)


class _ApiBase(unittest.TestCase):
    url: str
    admin: Any

    @classmethod
    def setUpClass(cls) -> None:
        cls.url = _require_safe_url()
        cls.admin = _connect(cls.url)
        with cls.admin.cursor() as cur:
            cur.execute("SELECT to_regclass('public.content_items') IS NOT NULL")
            ready = bool(cur.fetchone()[0])
        if not ready:
            _apply_schema(cls.url)
        with cls.admin.cursor() as cur:
            cur.execute("SELECT to_regclass('public.feature_flag_states') IS NOT NULL")
            flags_ready = bool(cur.fetchone()[0])
            cur.execute("SELECT to_regclass('public.meta_policies') IS NOT NULL")
            policy_ready = bool(cur.fetchone()[0])
        if not flags_ready:
            _apply_schema(cls.url)
        if not policy_ready:
            with cls.admin.cursor() as cur:
                cur.execute(
                    "CREATE TABLE IF NOT EXISTS meta_policies (id UUID PRIMARY KEY, tenant_id UUID NOT NULL)"
                )
        cls.created_role = False
        with cls.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            if cur.fetchone() is None:
                cur.execute(f"CREATE ROLE {APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD 'test-only'")
                cls.created_role = True
            else:
                cur.execute(f"ALTER ROLE {APP_ROLE} LOGIN PASSWORD 'test-only'")
            cur.execute(
                "GRANT SELECT ON clients, content_calendar, brand_kits, kb_claims, kb_sources, "
                "meta_policies, feature_flag_states TO rnosai_meta_app"
            )
            cur.execute("GRANT SELECT, INSERT, UPDATE ON content_items TO rnosai_meta_app")
            cur.execute("GRANT SELECT, INSERT ON content_variants, content_generation_costs TO rnosai_meta_app")
            cur.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON meta_llm_spend TO rnosai_meta_app")
            cur.execute("GRANT SELECT, INSERT, UPDATE ON meta_llm_platform_spend TO rnosai_meta_app")

    @classmethod
    def tearDownClass(cls) -> None:
        if getattr(cls, "created_role", False):
            with cls.admin.cursor() as cur:
                cur.execute(f"DROP OWNED BY {APP_ROLE}")
                cur.execute(f"DROP ROLE {APP_ROLE}")
        cls.admin.close()

    def setUp(self) -> None:
        self.guard = block_outbound_network()
        self.guard.__enter__()
        self.flags = dict(BASE_FLAGS)
        self.flags[LIVE_FLAG] = "1"
        self.env = mock.patch.dict(os.environ, self.flags, clear=False)
        self.env.start()
        os.environ["ANTHROPIC_API_KEY"] = FAKE_KEY
        with self.admin.cursor() as cur:
            for tenant, name in ((TENANT_A, "A"), (TENANT_B, "B")):
                cur.execute("INSERT INTO tenants (id, name) VALUES (%s, %s) ON CONFLICT DO NOTHING",
                            (tenant, f"FAKE {name}"))
            for client, tenant, code in ((CLIENT_A, TENANT_A, "LIVE-A"), (CLIENT_B, TENANT_B, "LIVE-B")):
                cur.execute(
                    "INSERT INTO clients (id, code, name, tenant_id) VALUES (%s, %s, %s, %s) ON CONFLICT DO NOTHING",
                    (client, code, f"FAKE {code}", tenant),
                )
            for table in ("content_generation_costs", "content_variants", "content_items", "content_calendar",
                          "kb_claims", "kb_sources", "brand_kits"):
                cur.execute(f"DELETE FROM {table} WHERE tenant_id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            cur.execute("DELETE FROM meta_llm_spend WHERE tenant_id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            cur.execute("DELETE FROM meta_llm_platform_spend")

    def tearDown(self) -> None:
        self.env.stop()
        self.guard.__exit__(None, None, None)

    def app_connect(self) -> Any:
        parsed = urlparse(self.url)
        app_url = parsed._replace(netloc=f"{APP_ROLE}:test-only@{parsed.hostname}:{parsed.port}").geturl()
        return _connect(app_url, autocommit=False)

    def slot(self, *, channel: str = "fb_page") -> str:
        slot = str(uuid.uuid4())
        with self.admin.cursor() as cur:
            cur.execute(
                "INSERT INTO content_calendar (id, tenant_id, client_id, channel, planned_at, status) "
                "VALUES (%s, %s, %s, %s, %s, 'planned')",
                (slot, TENANT_A, CLIENT_A, channel, datetime(2027, 3, 15, 9, 0, tzinfo=timezone.utc)),
            )
            cur.execute(
                "INSERT INTO brand_kits (id, tenant_id, client_id, version, voice) VALUES (%s, %s, %s, 1, %s)",
                (str(uuid.uuid4()), TENANT_A, CLIENT_A, "am"),
            )
        return slot

    def call(self, path: str, body: dict[str, Any], *, tenant: str = TENANT_A) -> tuple[int, dict[str, Any]]:
        from ptt_meta.content_generation_api import dispatch_content

        who = _Who()
        who.tenant = tenant
        deps = _Deps(self.app_connect, dict(os.environ))
        return dispatch_content(deps, who, "POST", path, {}, json.dumps(body).encode("utf-8"))

    def one(self, sql: str, args: tuple[Any, ...] = ()) -> Any:
        with self.admin.cursor() as cur:
            cur.execute(sql, args)
            return cur.fetchone()

    def brief(self, *, fmt: str = "post", text: str = "Gioi thieu can ho") -> str:
        status, payload = self.call("/content-generation/briefs", {
            "client_id": CLIENT_A,
            "calendar_id": self.slot(channel="fb_page"),
            "text": text,
            "format": fmt,
        })
        self.assertEqual(status, 200, payload)
        return str(payload["item"]["id"])


class TestContentLiveLlmApi(_ApiBase):
    def test_caption_reels_and_variant_are_drafts_and_write_both_cost_ledgers(self) -> None:
        bodies = {
            "caption": json.dumps(CAPTION_JSON),
            "reels": json.dumps(REELS_JSON),
            "variant": json.dumps(VARIANT_JSON),
        }
        seen: list[dict[str, Any]] = []

        def fake_open(req: Any, timeout: Any = None) -> _FakeResponse:
            del timeout
            payload = json.loads(req.data.decode("utf-8"))
            seen.append(payload)
            prompt = payload["messages"][0]["content"]
            if "TASK: caption" in prompt:
                self.assertNotIn("khach@example.com", prompt)
                self.assertIn("[email]", prompt)
            if "TASK: reels" in prompt:
                text = bodies["reels"]
            elif "TASK: variant" in prompt:
                text = bodies["variant"]
            else:
                text = bodies["caption"]
            self.assertEqual(payload["model"], "claude-sonnet-5-5")
            self.assertEqual(payload["max_tokens"], 2048)
            self.assertEqual(payload["thinking"], {"type": "between_tools"})
            self.assertEqual(payload["output_config"], {"effort": "low"})
            return _FakeResponse(_anthropic_ok(text, thinking=True))

        with mock.patch("urllib.request.urlopen", side_effect=fake_open):
            post_id = self.brief(text="Gioi thieu. Lien he khach@example.com")
            status, caption = self.call(f"/content-generation/items/{post_id}/caption", {"client_id": CLIENT_A})
            self.assertEqual(status, 200, caption)
            self.assertEqual(caption["item"]["status"], "draft")
            self.assertEqual(caption["item"]["caption"], CAPTION_JSON["caption"])
            reel_id = self.brief(fmt="reel", text="Kich ban reel")
            status, reels = self.call(f"/content-generation/items/{reel_id}/reels", {"client_id": CLIENT_A})
            self.assertEqual(status, 200, reels)
            self.assertEqual(reels["item"]["status"], "draft")
            self.assertTrue(reels["item"]["script"])
            status, variant = self.call(
                f"/content-generation/items/{post_id}/variants",
                {"client_id": CLIENT_A, "variant_variable": "hook"},
            )
            self.assertEqual(status, 200, variant)
            self.assertEqual(variant["item"]["status"], "draft")
            variant_id = variant["item"]["created_variant_id"]
            self.assertEqual(
                self.one("SELECT status FROM content_variants WHERE id = %s", (variant_id,))[0],
                "draft",
            )

        self.assertEqual(len(seen), 3)
        for item_id in (post_id, reel_id):
            cost = self.one(
                "SELECT role, kind, model FROM content_generation_costs WHERE content_item_id = %s ORDER BY created_at",
                (item_id,),
            )
            self.assertEqual(cost[0], "Creative")
            self.assertEqual(cost[1], "llm")
            self.assertEqual(cost[2], "claude-sonnet-5-5")
            self.assertEqual(self.one("SELECT status FROM content_items WHERE id = %s", (item_id,))[0], "draft")
        posted = self.one(
            "SELECT count(*) FROM meta_llm_spend WHERE tenant_id = %s AND status = 'posted'",
            (TENANT_A,),
        )[0]
        self.assertEqual(posted, 3)
        other = self.one("SELECT count(*) FROM meta_llm_spend WHERE tenant_id = %s", (TENANT_B,))[0]
        self.assertEqual(other, 0)

    def test_flag_off_missing_key_cap_and_api_error_do_not_store_copy(self) -> None:
        item_id = self.brief()

        os.environ[LIVE_FLAG] = "0"
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("network")) as opened:
            status, body = self.call(f"/content-generation/items/{item_id}/caption", {"client_id": CLIENT_A})
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "llm_failed")
        self.assertEqual(body.get("detail"), "live_transport_disabled")
        self.assertEqual(opened.call_count, 0)
        self.assertIsNone(self.one("SELECT caption FROM content_items WHERE id = %s", (item_id,))[0])

        os.environ[LIVE_FLAG] = "1"
        os.environ.pop("ANTHROPIC_API_KEY", None)
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("network")) as opened:
            status, body = self.call(f"/content-generation/items/{item_id}/caption", {"client_id": CLIENT_A})
        self.assertEqual(status, 400)
        self.assertEqual(body.get("detail"), "anthropic_api_key_missing")
        self.assertEqual(opened.call_count, 0)

        os.environ["ANTHROPIC_API_KEY"] = FAKE_KEY
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_llm_spend (
                    id, tenant_id, client_id, user_id, role_name, task_name, model_name, usage_kind,
                    input_tokens, output_tokens, cost_usd, period_day, period_month, status
                ) VALUES (%s, %s, %s, 'u', 'Creative', 'creative', 'm', 'background', 1, 1, 100, CURRENT_DATE,
                          date_trunc('month', CURRENT_DATE)::date, 'posted')
                """,
                (str(uuid.uuid4()), TENANT_A, CLIENT_A),
            )
            cur.execute(
                """
                INSERT INTO meta_llm_platform_spend (period_kind, period_start, cost_usd)
                VALUES ('day', CURRENT_DATE, 100), ('month', date_trunc('month', CURRENT_DATE)::date, 100)
                ON CONFLICT (period_kind, period_start) DO UPDATE SET cost_usd = EXCLUDED.cost_usd
                """
            )
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("network")) as opened:
            status, body = self.call(f"/content-generation/items/{item_id}/caption", {"client_id": CLIENT_A})
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "llm_cap_exceeded")
        self.assertEqual(opened.call_count, 0)

        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM meta_llm_spend WHERE tenant_id = %s", (TENANT_A,))
            cur.execute("DELETE FROM meta_llm_platform_spend")
        error = HTTPError("https://api.anthropic.com/v1/messages", 429, "slow", hdrs=None, fp=io.BytesIO(b"{}"))
        with mock.patch("urllib.request.urlopen", side_effect=error):
            status, body = self.call(f"/content-generation/items/{item_id}/caption", {"client_id": CLIENT_A})
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "llm_failed")
        self.assertEqual(body.get("detail"), "anthropic_rate_limited")
        self.assertIsNone(self.one("SELECT caption FROM content_items WHERE id = %s", (item_id,))[0])
        reserved = self.one(
            "SELECT count(*) FROM meta_llm_spend WHERE tenant_id = %s AND status = 'reserved'",
            (TENANT_A,),
        )[0]
        self.assertEqual(reserved, 0)

        with mock.patch("urllib.request.urlopen", return_value=_FakeResponse(
            _anthropic_ok(json.dumps(CAPTION_JSON), usage={"input_tokens": "bad", "output_tokens": 3})
        )):
            status, body = self.call(f"/content-generation/items/{item_id}/caption", {"client_id": CLIENT_A})
        self.assertEqual(status, 400)
        self.assertEqual(body.get("detail"), "llm_error")
        self.assertEqual(
            self.one("SELECT count(*) FROM meta_llm_spend WHERE tenant_id = %s AND status = 'reserved'", (TENANT_A,))[0],
            0,
        )

    def test_other_tenant_cannot_generate_this_item(self) -> None:
        item_id = self.brief()
        who_status, body = self.call(
            f"/content-generation/items/{item_id}/caption",
            {"client_id": CLIENT_B},
            tenant=TENANT_B,
        )
        self.assertIn(who_status, (403, 404))
        self.assertIsNone(self.one("SELECT caption FROM content_items WHERE id = %s", (item_id,))[0])
        del body

    def test_rnosai_meta_app_can_write_both_cost_tables(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT has_table_privilege(%s, 'meta_llm_spend', 'INSERT'), "
                "has_table_privilege(%s, 'content_generation_costs', 'INSERT')",
                (APP_ROLE, APP_ROLE),
            )
            spend_ok, content_ok = cur.fetchone()
        self.assertTrue(spend_ok)
        self.assertTrue(content_ok)
        sql = (ROOT / "docs/specs/2026-12-22-meta-agent-content-gd1-schema.sql").read_text(encoding="utf-8")
        llm_sql = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-llm.sql").read_text(encoding="utf-8")
        self.assertIsNone(re.search(r"(?m)^GRANT\b", sql))
        self.assertIsNone(re.search(r"(?m)^GRANT\b", llm_sql))
        with mock.patch("urllib.request.urlopen", return_value=_FakeResponse(_anthropic_ok(json.dumps(CAPTION_JSON)))):
            item_id = self.brief()
            status, body = self.call(f"/content-generation/items/{item_id}/caption", {"client_id": CLIENT_A})
        self.assertEqual(status, 200, body)
        self.assertEqual(
            self.one("SELECT count(*) FROM content_generation_costs WHERE content_item_id = %s", (item_id,))[0],
            1,
        )
        self.assertEqual(
            self.one("SELECT count(*) FROM meta_llm_spend WHERE tenant_id = %s AND status = 'posted'", (TENANT_A,))[0],
            1,
        )

    def test_tenant_db_flag_and_bad_env_go_through_cr_api_dispatch(self) -> None:
        from ptt_meta.cr_api import Deps, Identity, dispatch

        item_id = self.brief()
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM feature_flag_states WHERE tenant_id = %s AND flag_name = %s", (TENANT_A, LIVE_FLAG))
            cur.execute(
                """
                INSERT INTO feature_flag_states (tenant_id, flag_name, scope, enabled, updated_by, last_reason)
                VALUES (%s, %s, 'tenant', true, 'editor', 'bat thu nghiem')
                """,
                (TENANT_A, LIVE_FLAG),
            )
        os.environ.pop(LIVE_FLAG, None)
        who = Identity(tenant=TENANT_A, actor="editor", kind="staff", request_id="live-flag-db", client_scope="*")
        deps = Deps(repo=None, environ=dict(os.environ), connect=self.app_connect)
        with mock.patch("urllib.request.urlopen", return_value=_FakeResponse(_anthropic_ok(json.dumps(CAPTION_JSON), thinking=True))):
            status, body = dispatch(
                deps, who, "POST", f"/content-generation/items/{item_id}/caption", {},
                json.dumps({"client_id": CLIENT_A}).encode("utf-8"),
            )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["item"]["status"], "draft")

        other = self.brief(text="Ban nhap khac")
        os.environ[LIVE_FLAG] = "maybe"
        deps = Deps(repo=None, environ=dict(os.environ), connect=self.app_connect)
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("network")) as opened:
            status, body = dispatch(
                deps, who, "POST", f"/content-generation/items/{other}/caption", {},
                json.dumps({"client_id": CLIENT_A}).encode("utf-8"),
            )
        self.assertEqual(status, 400)
        self.assertEqual(body.get("detail"), "live_transport_disabled")
        self.assertEqual(opened.call_count, 0)
        self.assertIsNone(self.one("SELECT caption FROM content_items WHERE id = %s", (other,))[0])


if __name__ == "__main__":
    unittest.main()
