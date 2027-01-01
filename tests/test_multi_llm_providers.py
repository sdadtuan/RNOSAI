"""Multi-provider LLM transports. Mock HTTP only. No real API.

Postgres cases need PTT_META_MULTI_LLM_TEST_DATABASE_URL: database name contains test,
port is not 5432 or 5433.
"""
from __future__ import annotations

import json
import os
import unittest
from typing import Any
from unittest import mock
from urllib.error import HTTPError
from urllib.parse import urlparse

from tests.meta_agent_net_guard import OutboundNetworkBlocked, block_outbound_network

ROOT_FLAGS = {
    "PTT_META_AGENT_CONTENT_LLM_LIVE_ENABLED": "1",
    "PTT_META_AGENT_LLM_ENABLED": "1",
    "PTT_META_AGENT_LLM_PROVIDER_ANTHROPIC_ENABLED": "1",
    "PTT_META_AGENT_LLM_PROVIDER_OPENAI_ENABLED": "1",
    "PTT_META_AGENT_LLM_PROVIDER_GEMINI_ENABLED": "1",
    "PTT_META_AGENT_LLM_PROVIDER_XAI_ENABLED": "1",
    "ANTHROPIC_API_KEY": "test-anthropic-key",
    "OPENAI_API_KEY": "test-openai-key",
    "GEMINI_API_KEY": "test-gemini-key",
    "XAI_API_KEY": "test-xai-key",
}


class _Resp:
    def __init__(self, payload: dict[str, Any], status: int = 200) -> None:
        self.status = status
        self._raw = json.dumps(payload).encode("utf-8")

    def read(self) -> bytes:
        return self._raw

    def getcode(self) -> int:
        return self.status

    def __enter__(self) -> "_Resp":
        return self

    def __exit__(self, *args: object) -> None:
        return None


def _request(model: str) -> dict[str, Any]:
    return {"model": model, "prompt": "xin chao", "purpose": "primary", "max_tokens": 32}


class TestVendorTransports(unittest.TestCase):
    def setUp(self) -> None:
        self.guard = block_outbound_network()
        self.guard.__enter__()
        self.env = mock.patch.dict(os.environ, ROOT_FLAGS, clear=False)
        self.env.start()

    def tearDown(self) -> None:
        self.env.stop()
        self.guard.__exit__(None, None, None)

    def test_each_vendor_sends_documented_request_and_parses_usage(self) -> None:
        from ptt_meta.content_llm_transport import content_llm_transport
        from ptt_meta.llm_provider_select import set_call_context

        cases = [
            (
                "anthropic",
                "claude-sonnet-5-5",
                "https://api.anthropic.com/v1/messages",
                {"content": [{"type": "text", "text": "ok"}], "stop_reason": "end_turn", "usage": {"input_tokens": 3, "output_tokens": 2}},
            ),
            (
                "openai",
                "gpt-6-luna",
                "https://api.openai.com/v1/chat/completions",
                {"choices": [{"finish_reason": "stop", "message": {"content": "ok"}}], "usage": {"prompt_tokens": 3, "completion_tokens": 2}},
            ),
            (
                "gemini",
                "gemini-4-hydrogen",
                "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent",
                {
                    "candidates": [{"finishReason": "STOP", "content": {"parts": [{"text": "ok"}]}}],
                    "usageMetadata": {"promptTokenCount": 3, "candidatesTokenCount": 2, "thoughtsTokenCount": 1},
                },
            ),
            (
                "xai",
                "grok-4.3",
                "https://api.grok.com/v1/responses",
                {
                    "status": "completed",
                    "output": [{"type": "message", "content": [{"type": "output_text", "text": "ok"}]}],
                    "usage": {"input_tokens": 3, "output_tokens": 2},
                },
            ),
        ]
        for provider, model, url, payload in cases:
            set_call_context({"selection": {"provider": provider, "model": model, "fallback_enabled": False, "fallback_providers": []}})
            seen: dict[str, Any] = {}

            def fake(req: Any, timeout: int = 0, payload: dict[str, Any] = payload, url: str = url) -> _Resp:
                seen["url"] = req.full_url
                seen["body"] = json.loads(req.data.decode("utf-8"))
                seen["headers"] = {key.lower(): value for key, value in req.header_items()}
                self.assertEqual(req.full_url, url)
                return _Resp(payload)

            with mock.patch("urllib.request.urlopen", side_effect=fake):
                reply = content_llm_transport(_request(model))
            set_call_context(None)
            self.assertTrue(reply["ok"], reply)
            self.assertEqual(reply["text"], "ok")
            self.assertEqual(reply["provider"], provider)
            self.assertEqual(reply["input_tokens"], 3)
            if provider == "anthropic":
                self.assertEqual(seen["body"]["thinking"], {"type": "between_tools"})
                self.assertEqual(seen["body"]["output_config"], {"effort": "low"})
                self.assertEqual(seen["headers"]["x-api-key"], "test-anthropic-key")
                self.assertEqual(reply["output_tokens"], 2)
            if provider == "openai":
                self.assertEqual(seen["body"]["max_completion_tokens"], 32)
                self.assertEqual(seen["body"]["reasoning_effort"], "low")
                self.assertTrue(seen["headers"]["authorization"].startswith("Bearer "))
                self.assertEqual(reply["output_tokens"], 2)
            if provider == "gemini":
                self.assertEqual(seen["body"]["generationConfig"]["thinkingConfig"]["thinkingLevel"], "LOW")
                self.assertEqual(seen["headers"]["x-goog-api-key"], "test-gemini-key")
                self.assertNotIn("key=", seen["url"])
                self.assertEqual(reply["output_tokens"], 3)
            if provider == "xai":
                self.assertEqual(seen["body"]["reasoning"], {"effort": "low"})
                self.assertIs(seen["body"]["store"], False)
                self.assertEqual(reply["output_tokens"], 2)

    def test_truncated_and_http_errors_fail_closed(self) -> None:
        from ptt_meta.content_llm_transport import content_llm_transport
        from ptt_meta.llm_provider_select import set_call_context

        truncated = {
            "anthropic": ("claude-sonnet-5-5", {"stop_reason": "max_tokens", "content": [], "usage": {}}),
            "openai": ("gpt-6-luna", {"choices": [{"finish_reason": "length", "message": {"content": "x"}}]}),
            "gemini": ("gemini-4-hydrogen", {"candidates": [{"finishReason": "MAX_TOKENS", "content": {"parts": [{"text": "x"}]}}]}),
            "xai": ("grok-4.3", {"status": "incomplete", "output": []}),
        }
        for provider, (model, payload) in truncated.items():
            set_call_context({"selection": {"provider": provider, "model": model, "fallback_enabled": False}})
            with mock.patch("urllib.request.urlopen", return_value=_Resp(payload)):
                reply = content_llm_transport(_request(model))
            self.assertEqual(reply["reason"], "response_truncated", provider)
        set_call_context({"selection": {"provider": "openai", "model": "gpt-6-luna", "fallback_enabled": False}})
        for code, reason in ((401, "openai_unauthorized"), (429, "openai_rate_limited"), (503, "openai_unavailable"), (400, "llm_error")):
            err = HTTPError("https://api.openai.com/v1/chat/completions", code, "no", hdrs=None, fp=None)
            with mock.patch("urllib.request.urlopen", side_effect=err):
                reply = content_llm_transport(_request("gpt-6-luna"))
            self.assertEqual(reply, {"ok": False, "reason": reason})
            self.assertNotIn("no", json.dumps(reply))
        set_call_context(None)

    def test_missing_key_flag_off_and_cascade(self) -> None:
        from ptt_meta.content_llm_transport import content_llm_transport
        from ptt_meta.llm_provider_select import set_call_context

        set_call_context({"selection": {"provider": "openai", "model": "gpt-6-luna", "fallback_enabled": False}})
        os.environ.pop("OPENAI_API_KEY", None)
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("network")):
            self.assertEqual(content_llm_transport(_request("gpt-6-luna"))["reason"], "openai_api_key_missing")
        os.environ["OPENAI_API_KEY"] = "test-openai-key"
        os.environ["PTT_META_AGENT_LLM_PROVIDER_OPENAI_ENABLED"] = "0"
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("network")):
            self.assertEqual(content_llm_transport(_request("gpt-6-luna"))["reason"], "provider_disabled")
        os.environ["PTT_META_AGENT_LLM_PROVIDER_OPENAI_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_LLM_ENABLED"] = "0"
        with mock.patch("urllib.request.urlopen", side_effect=AssertionError("network")):
            self.assertEqual(content_llm_transport(_request("gpt-6-luna"))["reason"], "provider_disabled")
        set_call_context(None)

    def test_fallback_only_on_retryable_errors(self) -> None:
        from ptt_meta.content_llm_transport import content_llm_transport
        from ptt_meta.llm_provider_select import set_call_context

        selection = {
            "provider": "openai",
            "model": "gpt-6-luna",
            "fallback_enabled": True,
            "fallback_providers": ["anthropic"],
        }
        set_call_context({"selection": selection, "prices": {"anthropic": ["claude-sonnet-5-5"]}})
        calls = {"n": 0}

        def rate_then_ok(req: Any, timeout: int = 0) -> _Resp:
            calls["n"] += 1
            if "openai.com" in req.full_url:
                raise HTTPError(req.full_url, 429, "limit", hdrs=None, fp=None)
            return _Resp(
                {
                    "content": [{"type": "text", "text": "backup"}],
                    "stop_reason": "end_turn",
                    "usage": {"input_tokens": 1, "output_tokens": 1},
                }
            )

        with mock.patch("urllib.request.urlopen", side_effect=rate_then_ok):
            reply = content_llm_transport(_request("gpt-6-luna"))
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(reply["provider"], "anthropic")
        self.assertEqual(calls["n"], 2)

        def unauthorized(req: Any, timeout: int = 0) -> _Resp:
            raise HTTPError(req.full_url, 401, "no", hdrs=None, fp=None)

        with mock.patch("urllib.request.urlopen", side_effect=unauthorized) as opened:
            reply = content_llm_transport(_request("gpt-6-luna"))
        self.assertEqual(reply["reason"], "openai_unauthorized")
        self.assertEqual(opened.call_count, 1)

        selection["fallback_enabled"] = False
        with mock.patch("urllib.request.urlopen", side_effect=rate_then_ok) as opened:
            reply = content_llm_transport(_request("gpt-6-luna"))
        self.assertEqual(reply["reason"], "openai_rate_limited")
        self.assertEqual(opened.call_count, 1)
        set_call_context(None)

    def test_net_guard_blocks_vendor_hosts(self) -> None:
        import urllib.request

        for url in (
            "https://api.openai.com/v1/chat/completions",
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent",
            "https://api.grok.com/v1/responses",
            "https://api.anthropic.com/v1/messages",
        ):
            with self.assertRaises(OutboundNetworkBlocked):
                urllib.request.urlopen(url)

    def test_unpriced_override_is_refused_before_transport(self) -> None:
        from ptt_meta.llm_gateway import complete

        called = {"n": 0}

        def transport(request: dict[str, Any]) -> dict[str, Any]:
            called["n"] += 1
            return {"ok": True, "text": "x", "input_tokens": 1, "output_tokens": 1}

        answer = complete(
            task="creative",
            prompt="hello",
            facts={},
            gates={},
            usage="background",
            role_name="Creative",
            transport=transport,
            _test_ledger={},
            tenant_id="t",
            client_id="c",
            user_id="u",
            input_tokens=4,
            output_tokens_estimate=8,
            cross_check=False,
            model_override="not-a-priced-model",
        )
        self.assertFalse(answer["ok"])
        self.assertEqual(answer["reason"], "model_price_missing")
        self.assertEqual(called["n"], 0)

    def test_task_cap_refuses_before_transport(self) -> None:
        from ptt_meta.llm_gateway import complete, set_price_override

        called = {"n": 0}

        def transport(request: dict[str, Any]) -> dict[str, Any]:
            called["n"] += 1
            return {"ok": True, "text": "x", "input_tokens": 1, "output_tokens": 1}

        set_price_override({"gpt-6.3-astra": {"input": "8", "output": "40"}})
        try:
            answer = complete(
                task="creative",
                prompt="hello",
                facts={},
                gates={},
                usage="background",
                role_name="Creative",
                transport=transport,
                _test_ledger={},
                tenant_id="t",
                client_id="c",
                user_id="u",
                input_tokens=200000,
                output_tokens_estimate=2048,
                cross_check=False,
                model_override="gpt-6.3-astra",
            )
        finally:
            set_price_override(None)
        self.assertFalse(answer["ok"])
        self.assertEqual(answer["reason"], "task_cap")
        self.assertEqual(called["n"], 0)

    def test_other_gateway_call_keeps_default_transport_closed(self) -> None:
        from ptt_meta.llm_gateway import complete

        answer = complete(
            task="summary",
            prompt="hello",
            usage="background",
            role_name="Reporter",
            _test_ledger={},
            tenant_id="t",
            client_id="c",
            user_id="u",
            input_tokens=4,
            output_tokens_estimate=8,
            cross_check=False,
        )
        self.assertFalse(answer["ok"])
        self.assertIn(answer["reason"], {"anthropic_api_key_missing", "live_transport_disabled", "llm_disabled"})


class TestSelectionDb(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        url = os.environ.get("PTT_META_MULTI_LLM_TEST_DATABASE_URL", "").strip()
        if not url:
            raise unittest.SkipTest("PTT_META_MULTI_LLM_TEST_DATABASE_URL is not set")
        parsed = urlparse(url)
        if "test" not in parsed.path.rsplit("/", 1)[-1] or parsed.port in (None, 5432, 5433):
            raise unittest.SkipTest("throwaway database required")
        import psycopg2

        cls.conn = psycopg2.connect(url)
        cls.conn.autocommit = True
        root = os.path.dirname(os.path.dirname(__file__))
        with cls.conn.cursor() as cur:
            cur.execute("CREATE TABLE IF NOT EXISTS tenants (id UUID PRIMARY KEY, name TEXT)")
            cur.execute(
                "CREATE TABLE IF NOT EXISTS schema_migrations (version VARCHAR(64) PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT now(), description TEXT)"
            )
            cur.execute("INSERT INTO tenants (id, name) VALUES (%s, 'A'), (%s, 'B') ON CONFLICT DO NOTHING",
                        ("aaaaaaaa-0000-4000-8000-00000000000a", "bbbbbbbb-0000-4000-8000-00000000000b"))
        with open(os.path.join(root, "docs/specs/2027-01-01-meta-llm-providers.sql"), encoding="utf-8") as handle:
            sql = handle.read()
        with cls.conn.cursor() as cur:
            cur.execute(sql)

    @classmethod
    def tearDownClass(cls) -> None:
        if getattr(cls, "conn", None) is not None:
            cls.conn.close()

    def test_tenant_task_beats_tenant_and_rls_hides_other_tenant(self) -> None:
        from ptt_meta.llm_provider_select import clear_selection_cache, resolve_selection

        tenant_a = "aaaaaaaa-0000-4000-8000-00000000000a"
        tenant_b = "bbbbbbbb-0000-4000-8000-00000000000b"
        clear_selection_cache()
        with self.conn.cursor() as cur:
            cur.execute("DELETE FROM llm_provider_selections")
            cur.execute(
                """
                INSERT INTO llm_provider_selections (tenant_id, scope, task_name, provider, model)
                VALUES (%s, 'tenant', NULL, 'openai', 'gpt-6-luna'),
                       (%s, 'tenant', 'content_reels', 'gemini', 'gemini-4-hydrogen')
                """,
                (tenant_a, tenant_a),
            )
        caption = resolve_selection(self.conn, tenant_a, "content_caption")
        reels = resolve_selection(self.conn, tenant_a, "content_reels")
        self.assertEqual(caption["model"], "gpt-6-luna")
        self.assertEqual(caption["source"], "tenant")
        self.assertEqual(reels["model"], "gemini-4-hydrogen")
        self.assertEqual(reels["source"], "tenant_task")
        other = resolve_selection(self.conn, tenant_b, "content_caption")
        self.assertEqual(other["source"], "policy")
        with self.conn.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, false)", (tenant_b,))
            cur.execute("SET ROLE NONE")
        sql = open(os.path.join(os.path.dirname(os.path.dirname(__file__)), "docs/specs/2027-01-01-meta-llm-providers.sql"), encoding="utf-8").read()
        self.assertNotRegex(sql, r"(?m)^GRANT\b")
        self.assertIn("FORCE ROW LEVEL SECURITY", sql)
        down = open(os.path.join(os.path.dirname(os.path.dirname(__file__)), "docs/specs/2027-01-01-meta-llm-providers.down.sql"), encoding="utf-8").read()
        self.assertIn("meta-llm-providers", down)
