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


_OK_REPLIES: dict[str, dict[str, Any]] = {
    "api.anthropic.com": {"content": [{"type": "text", "text": "ok"}], "stop_reason": "end_turn", "usage": {"input_tokens": 4, "output_tokens": 2}},
    "api.openai.com": {"choices": [{"finish_reason": "stop", "message": {"content": "ok"}}], "usage": {"prompt_tokens": 4, "completion_tokens": 2}},
    "generativelanguage.googleapis.com": {
        "candidates": [{"finishReason": "STOP", "content": {"parts": [{"text": "ok"}]}}],
        "usageMetadata": {"promptTokenCount": 4, "candidatesTokenCount": 2},
    },
    "api.grok.com": {
        "status": "completed",
        "output": [{"type": "message", "content": [{"type": "output_text", "text": "ok"}]}],
        "usage": {"input_tokens": 4, "output_tokens": 2},
    },
}


class _FakeConn:
    """Records the price read. rows=None makes that read fail."""

    def __init__(self, rows: list[tuple[str, str, str]] | None) -> None:
        self.rows = rows
        self.events: list[str] = []
        self.autocommit = True

    def cursor(self) -> "_FakeConn":
        return self

    def __enter__(self) -> "_FakeConn":
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> None:
        if "'app.tenant_id', %s, true" in sql:
            self.events.append(f"tenant:{params[0]}")
        elif "FROM llm_model_prices" in sql:
            self.events.append(f"prices:{params[0]}")
            if self.rows is None:
                raise RuntimeError("price read failed")

    def fetchone(self) -> tuple[str]:
        return ("llm_model_prices",)

    def fetchall(self) -> list[tuple[str, str, str]]:
        return list(self.rows or [])

    def commit(self) -> None:
        self.events.append("commit")

    def rollback(self) -> None:
        self.events.append("rollback")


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
        set_call_context(
            {
                "selection": selection,
                "fallback_models": {"anthropic": "claude-haiku-5-5"},
                "model_prices": {
                    "gpt-6-luna": {"input": "0.10", "output": "0.50"},
                    "claude-haiku-5-5": {"input": "0.10", "output": "0.50"},
                },
                "reserve_usd": "0.01",
                "task_cap_usd": "0.50",
            }
        )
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

    def test_xai_content_filter_is_blocked(self) -> None:
        from ptt_meta.content_llm_transport import content_llm_transport
        from ptt_meta.llm_provider_select import set_call_context

        set_call_context({"selection": {"provider": "xai", "model": "grok-4.3", "fallback_enabled": True, "fallback_providers": ["openai"]}})
        payload = {"status": "incomplete", "incomplete_details": {"reason": "content_filter"}, "output": []}
        with mock.patch("urllib.request.urlopen", return_value=_Resp(payload)) as opened:
            reply = content_llm_transport(_request("grok-4.3"))
        self.assertEqual(reply["reason"], "content_blocked")
        self.assertEqual(opened.call_count, 1)
        set_call_context(None)

    def _light_call(self, provider: str, model: str, spent: str, *, prices: dict[str, Any] | None = None,
                    conn: Any = None, output: int = 1000) -> tuple[dict[str, Any], list[tuple[str, str]]]:
        from decimal import Decimal

        from ptt_meta.content_llm_transport import content_llm_transport
        from ptt_meta.llm_gateway import complete, set_price_override
        from ptt_meta.llm_provider_catalog import SEED_PRICES
        from ptt_meta.llm_provider_select import set_call_context

        calls: list[tuple[str, str]] = []

        def fake(req: Any, timeout: int = 0) -> _Resp:
            del timeout
            host = urlparse(req.full_url).hostname or ""
            body = json.loads(req.data.decode("utf-8"))
            sent = body.get("model") or req.full_url.rsplit("/", 1)[-1].split(":")[0]
            calls.append((host, sent))
            return _Resp(_OK_REPLIES.get(host, _OK_REPLIES["api.anthropic.com"]))

        if prices is None:
            pair = SEED_PRICES.get(provider, {}).get(model)
            prices = {model: {"input": pair[0], "output": pair[1]}} if pair else {}
        set_call_context({"selection": {"provider": provider, "model": model, "fallback_enabled": False, "fallback_providers": []}})
        set_price_override(prices or None)
        store = {"conn": conn} if conn is not None else {"_test_ledger": {"spent": {"tenant_day": Decimal(spent)}}}
        try:
            with mock.patch("urllib.request.urlopen", side_effect=fake):
                answer = complete(
                    task="creative",
                    prompt="hello",
                    facts={},
                    gates={
                        "preflight": "PASS",
                        "pin": "unpinned",
                        "sac": "PASS",
                        "needs_approval": False,
                        "over_cap": False,
                    },
                    usage="background",
                    role_name="Creative",
                    transport=content_llm_transport,
                    tenant_id="t",
                    client_id="c",
                    user_id="u",
                    input_tokens=100,
                    output_tokens_estimate=output,
                    cross_check=False,
                    model_override=model,
                    **store,
                )
        finally:
            set_price_override(None)
            set_call_context(None)
        return answer, calls

    def test_light_downgrade_keeps_the_gateway_model(self) -> None:
        answer, calls = self._light_call("anthropic", "claude-sonnet-5-5", "2.70")
        self.assertTrue(answer["ok"], answer)
        self.assertEqual(answer["model"], "claude-haiku-5-5")
        self.assertEqual(calls, [("api.anthropic.com", "claude-haiku-5-5")])

    def _assert_vendor_downgrade(self, provider: str, host: str, model: str, cheapest: str) -> None:
        from decimal import Decimal

        from ptt_meta.llm_gateway import _price_row
        from ptt_meta.llm_provider_catalog import SEED_PRICES

        below, calls = self._light_call(provider, model, "0")
        self.assertTrue(below["ok"], below)
        self.assertEqual(calls, [(host, model)])

        answer, calls = self._light_call(provider, model, "2.70")
        self.assertTrue(answer["ok"], answer)
        self.assertTrue(answer["light_only"])
        self.assertEqual(answer["model"], cheapest)
        self.assertEqual(answer["provider"], provider)
        self.assertEqual(calls, [(host, cheapest)])
        self.assertFalse(any("anthropic.com" in seen for seen, _model in calls))
        with self.assertRaises(KeyError):
            _price_row(cheapest)

        kept, calls = self._light_call(provider, cheapest, "2.70")
        self.assertTrue(kept["ok"], kept)
        self.assertEqual(kept["model"], cheapest)
        self.assertEqual(calls, [(host, cheapest)])

        pair = SEED_PRICES[provider][cheapest]
        cost = (Decimal(pair[0]) * 100 + Decimal(pair[1]) * 1000) / Decimal(1000000)
        for spent in ("3", str(Decimal("3") - cost / 2)):
            stopped, calls = self._light_call(provider, cheapest, spent)
            self.assertFalse(stopped["ok"])
            self.assertEqual(stopped["reason"], "cb-06")
            self.assertEqual(calls, [])
        stopped, calls = self._light_call(provider, model, "3")
        self.assertEqual(stopped["reason"], "cb-06")
        self.assertEqual(calls, [])

    def test_light_downgrade_stays_on_openai(self) -> None:
        self._assert_vendor_downgrade("openai", "api.openai.com", "gpt-6.2-sol", "gpt-6-luna")

    def test_light_downgrade_stays_on_gemini(self) -> None:
        self._assert_vendor_downgrade("gemini", "generativelanguage.googleapis.com", "gemini-4-carbon", "gemini-helium")
        kept, calls = self._light_call("gemini", "gemini-4-hydrogen", "2.70")
        self.assertEqual(kept["model"], "gemini-4-hydrogen")
        self.assertEqual(calls, [("generativelanguage.googleapis.com", "gemini-4-hydrogen")])

    def test_light_downgrade_stays_on_xai(self) -> None:
        self._assert_vendor_downgrade("xai", "api.grok.com", "grok-4.7", "grok-4.3")

    def _locked_call(self, conn: "_FakeConn", spent: str = "2.70") -> tuple[dict[str, Any], list[tuple[str, str]], list[str]]:
        from decimal import Decimal

        reserved: list[str] = []
        with mock.patch("ptt_meta.llm_gateway._lock", side_effect=lambda c: c.events.append("lock")), \
                mock.patch("ptt_meta.llm_gateway._spent", return_value={"tenant_day": Decimal(spent)}), \
                mock.patch("ptt_meta.llm_gateway._insert_spend", side_effect=lambda c, **kw: reserved.append(kw["model"])), \
                mock.patch("ptt_meta.llm_gateway._add_platform"), \
                mock.patch("ptt_meta.llm_gateway._settle"):
            answer, calls = self._light_call("openai", "gpt-6.2-sol", spent, conn=conn)
        return answer, calls, reserved

    def test_light_downgrade_reads_db_prices_with_tenant(self) -> None:
        conn = _FakeConn([("gpt-6.2-sol", "2", "10"), ("gpt-6.1-terra", "0.5", "2"), ("gpt-6-luna", "0.1", "20")])
        answer, calls, reserved = self._locked_call(conn)
        self.assertTrue(answer["ok"], answer)
        self.assertEqual(calls, [("api.openai.com", "gpt-6.1-terra")])
        self.assertEqual(reserved, ["gpt-6.1-terra"])
        self.assertEqual(conn.events[:4], ["tenant:t", "prices:openai", "commit", "lock"])

    def test_light_downgrade_uses_seed_prices_when_db_read_fails(self) -> None:
        conn = _FakeConn(None)
        answer, calls, reserved = self._locked_call(conn)
        self.assertTrue(answer["ok"], answer)
        self.assertEqual(calls, [("api.openai.com", "gpt-6-luna")])
        self.assertEqual(reserved, ["gpt-6-luna"])
        self.assertEqual(conn.events[:4], ["tenant:t", "prices:openai", "rollback", "lock"])

    def test_light_downgrade_over_cap_on_db_path_stops(self) -> None:
        answer, calls, reserved = self._locked_call(_FakeConn([]), spent="3")
        self.assertEqual(answer["reason"], "cb-06")
        self.assertEqual((calls, reserved), ([], []))

    def test_seed_prices_match_the_migration(self) -> None:
        import re
        from decimal import Decimal

        from ptt_meta.llm_provider_catalog import CATALOG_MODELS, SEED_PRICES

        path = os.path.join(os.path.dirname(os.path.dirname(__file__)), "docs/specs/2027-01-01-meta-llm-providers.sql")
        with open(path, encoding="utf-8") as handle:
            rows = re.findall(r"\('(\w+)', '([^']+)', ([\d.]+), ([\d.]+), DATE", handle.read())
        seeded = {(p, m): (Decimal(i), Decimal(o)) for p, m, i, o in rows if p != "anthropic"}
        code = {(p, m): (Decimal(i), Decimal(o)) for p, table in SEED_PRICES.items() for m, (i, o) in table.items()}
        self.assertEqual(code, seeded)
        for provider, table in SEED_PRICES.items():
            self.assertEqual(set(table), set(CATALOG_MODELS[provider]))

    def test_fallback_does_not_exceed_the_reserved_price(self) -> None:
        from ptt_meta.content_llm_transport import content_llm_transport
        from ptt_meta.llm_provider_select import set_call_context

        set_call_context(
            {
                "selection": {
                    "provider": "openai",
                    "model": "gpt-6-luna",
                    "fallback_enabled": True,
                    "fallback_providers": ["anthropic"],
                },
                "fallback_models": {"anthropic": "claude-opus-5-5"},
                "model_prices": {
                    "gpt-6-luna": {"input": "0.10", "output": "0.50"},
                    "claude-opus-5-5": {"input": "4", "output": "20"},
                },
                "reserve_usd": "0.01",
                "task_cap_usd": "0.50",
            }
        )

        def rate_limited(req: Any, timeout: int = 0) -> _Resp:
            del timeout
            raise HTTPError(req.full_url, 429, "limit", hdrs=None, fp=None)

        with mock.patch("urllib.request.urlopen", side_effect=rate_limited) as opened:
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
    role = "rnosai_meta_app"

    @classmethod
    def setUpClass(cls) -> None:
        url = os.environ.get("PTT_META_MULTI_LLM_TEST_DATABASE_URL", "").strip()
        if not url:
            raise unittest.SkipTest("PTT_META_MULTI_LLM_TEST_DATABASE_URL is not set")
        parsed = urlparse(url)
        if "test" not in parsed.path.rsplit("/", 1)[-1] or parsed.port in (None, 5432, 5433):
            raise unittest.SkipTest("throwaway database required")
        import psycopg2

        cls.admin = psycopg2.connect(url)
        cls.admin.autocommit = True
        root = os.path.dirname(os.path.dirname(__file__))
        with cls.admin.cursor() as cur:
            cur.execute("CREATE TABLE IF NOT EXISTS tenants (id UUID PRIMARY KEY, name TEXT)")
            cur.execute(
                "CREATE TABLE IF NOT EXISTS schema_migrations (version VARCHAR(64) PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT now(), description TEXT)"
            )
            cur.execute("INSERT INTO tenants (id, name) VALUES (%s, 'A'), (%s, 'B') ON CONFLICT DO NOTHING",
                        ("aaaaaaaa-0000-4000-8000-00000000000a", "bbbbbbbb-0000-4000-8000-00000000000b"))
        with open(os.path.join(root, "docs/specs/2027-01-01-meta-llm-providers.sql"), encoding="utf-8") as handle:
            sql = handle.read()
        with cls.admin.cursor() as cur:
            cur.execute(sql)
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (cls.role,))
            cls.created_role = cur.fetchone() is None
            if cls.created_role:
                cur.execute(f"CREATE ROLE {cls.role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD 'test-only'")
            else:
                cur.execute(f"ALTER ROLE {cls.role} LOGIN PASSWORD 'test-only'")
            cur.execute(f"GRANT SELECT, INSERT, UPDATE ON llm_provider_selections TO {cls.role}")
            cur.execute(f"GRANT SELECT, INSERT ON llm_provider_audit_log TO {cls.role}")
            cur.execute(f"GRANT SELECT ON llm_model_prices TO {cls.role}")
        app_url = parsed._replace(netloc=f"{cls.role}:test-only@{parsed.hostname}:{parsed.port}").geturl()
        cls.conn = psycopg2.connect(app_url)
        cls.conn.autocommit = True
        with cls.conn.cursor() as cur:
            cur.execute("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user")
            flags = cur.fetchone()
        if flags != (False, False):
            raise AssertionError(f"expected NOSUPERUSER NOBYPASSRLS, got {flags}")

    @classmethod
    def tearDownClass(cls) -> None:
        if getattr(cls, "conn", None) is not None:
            cls.conn.close()
        admin = getattr(cls, "admin", None)
        if admin is not None:
            if getattr(cls, "created_role", False):
                with admin.cursor() as cur:
                    cur.execute(f"DROP OWNED BY {cls.role}")
                    cur.execute(f"DROP ROLE {cls.role}")
            admin.close()

    def test_selection_order_under_rls(self) -> None:
        from ptt_meta.llm_provider_select import clear_selection_cache, resolve_selection

        tenant_a = "aaaaaaaa-0000-4000-8000-00000000000a"
        tenant_b = "bbbbbbbb-0000-4000-8000-00000000000b"
        clear_selection_cache()
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM llm_provider_selections")
            cur.execute(
                """
                INSERT INTO llm_provider_selections (tenant_id, scope, task_name, provider, model)
                VALUES (%s, 'system', NULL, 'xai', 'grok-4.3')
                """,
                (tenant_b,),
            )
        with mock.patch.dict(os.environ, {"PTT_META_AGENT_DEFAULT_TENANT_ID": tenant_b}, clear=False):
            system = resolve_selection(self.conn, tenant_a, "content_caption")
        self.assertEqual(system["source"], "system")
        self.assertEqual(system["model"], "grok-4.3")
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO llm_provider_selections (tenant_id, scope, task_name, provider, model)
                VALUES (%s, 'tenant', NULL, 'openai', 'gpt-6-luna')
                """,
                (tenant_a,),
            )
        clear_selection_cache()
        with mock.patch.dict(os.environ, {"PTT_META_AGENT_DEFAULT_TENANT_ID": tenant_b}, clear=False):
            tenant = resolve_selection(self.conn, tenant_a, "content_caption")
        self.assertEqual(tenant["source"], "tenant")
        self.assertEqual(tenant["model"], "gpt-6-luna")
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO llm_provider_selections (tenant_id, scope, task_name, provider, model)
                VALUES (%s, 'tenant', 'content_reels', 'gemini', 'gemini-4-hydrogen')
                """,
                (tenant_a,),
            )
        clear_selection_cache()
        reels = resolve_selection(self.conn, tenant_a, "content_reels")
        self.assertEqual(reels["source"], "tenant_task")
        self.assertEqual(reels["model"], "gemini-4-hydrogen")
        clear_selection_cache()
        with mock.patch.dict(os.environ, {"PTT_META_AGENT_DEFAULT_TENANT_ID": tenant_b}, clear=False):
            other = resolve_selection(self.conn, tenant_b, "content_caption")
        self.assertEqual(other["source"], "system")
        sql = open(os.path.join(os.path.dirname(os.path.dirname(__file__)), "docs/specs/2027-01-01-meta-llm-providers.sql"), encoding="utf-8").read()
        self.assertNotRegex(sql, r"(?m)^GRANT\b")
        self.assertIn("FORCE ROW LEVEL SECURITY", sql)

    def test_cached_selection_still_reads_vendor_prices(self) -> None:
        from ptt_meta.llm_provider_select import clear_selection_cache, price_for, resolve_selection

        tenant_a = "aaaaaaaa-0000-4000-8000-00000000000a"
        cases = (
            ("openai", "gpt-6-luna", "content_caption"),
            ("gemini", "gemini-4-hydrogen", "content_reels"),
            ("xai", "grok-4.3", "content_variants"),
        )
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM llm_provider_selections")
            for provider, model, task in cases:
                cur.execute(
                    """
                    INSERT INTO llm_provider_selections (tenant_id, scope, task_name, provider, model)
                    VALUES (%s, 'tenant', %s, %s, %s)
                    """,
                    (tenant_a, task, provider, model),
                )
        for provider, model, task in cases:
            clear_selection_cache()
            first = resolve_selection(self.conn, tenant_a, task)
            self.assertEqual(first["model"], model)
            self.assertIsNotNone(price_for(self.conn, tenant_a, provider, model))
            second = resolve_selection(self.conn, tenant_a, task)
            self.assertEqual(second["model"], model)
            priced = price_for(self.conn, tenant_a, provider, model)
            self.assertIsNotNone(priced, provider)
            self.assertIn("input", priced or {})

    def test_vendor_prices_under_rls(self) -> None:
        from decimal import Decimal

        from ptt_meta.llm_provider_catalog import SEED_PRICES
        from ptt_meta.llm_provider_select import vendor_prices

        tenant_a = "aaaaaaaa-0000-4000-8000-00000000000a"
        for provider, table in SEED_PRICES.items():
            found = vendor_prices(self.conn, tenant_a, provider)
            self.assertEqual(
                {m: (Decimal(r["input"]), Decimal(r["output"])) for m, r in found.items()},
                {m: (Decimal(i), Decimal(o)) for m, (i, o) in table.items()},
            )
        # Without a tenant RLS hides every row, which also proves the rows above came from the table.
        self.assertEqual(vendor_prices(self.conn, "", "xai"), {})

    def test_audit_log_is_append_only(self) -> None:
        tenant_a = "aaaaaaaa-0000-4000-8000-00000000000a"
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO llm_provider_audit_log
                  (tenant_id, task_name, action, actor_user_id, reason)
                VALUES (%s, 'content_caption', 'selection_update', 'staff', 'kiem tra audit')
                """,
                (tenant_a,),
            )
        with self.assertRaises(Exception):
            with self.admin.cursor() as cur:
                cur.execute("UPDATE llm_provider_audit_log SET reason = 'sua lai ly do'")
        with self.assertRaises(Exception):
            with self.admin.cursor() as cur:
                cur.execute("DELETE FROM llm_provider_audit_log")

    def test_zz_down_sql_removes_the_tables(self) -> None:
        down = os.path.join(
            os.path.dirname(os.path.dirname(__file__)),
            "docs/specs/2027-01-01-meta-llm-providers.down.sql",
        )
        with open(down, encoding="utf-8") as handle:
            sql = handle.read()
        self.assertIn("meta-llm-providers", sql)
        with self.admin.cursor() as cur:
            cur.execute(sql)
            cur.execute("SELECT to_regclass('public.llm_provider_selections')")
            self.assertIsNone(cur.fetchone()[0])
            cur.execute("SELECT to_regclass('public.llm_provider_audit_log')")
            self.assertIsNone(cur.fetchone()[0])
            cur.execute("SELECT to_regclass('public.llm_model_prices')")
            self.assertIsNone(cur.fetchone()[0])
            cur.execute("SELECT 1 FROM schema_migrations WHERE version = 'meta-llm-providers'")
            self.assertIsNone(cur.fetchone())
