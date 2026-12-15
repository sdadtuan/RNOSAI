"""C15: the gateway prices a mock call and stops at the owner caps. No network."""
from __future__ import annotations

import logging
import os
import threading
import unittest
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[1]
TENANT = "00000000-0000-4000-8000-0000000000a1"
CLIENT = "00000000-0000-4000-8000-0000000000c1"
GATES = {"preflight": "PASS", "pin": "unpinned", "sac": "PASS", "needs_approval": False, "over_cap": False}
FACTS = {"numbers": [{"type": "count", "value": 3, "ref": "leads"}]}
ZERO = {
    "platform_day": Decimal("0"),
    "platform_month": Decimal("0"),
    "tenant_day": Decimal("0"),
    "tenant_month": Decimal("0"),
}


class MockTransport:
    def __init__(self, text: str = "Có 3 leads.", *, block: bool = False) -> None:
        self.text = text
        self.block = block
        self.calls: list[dict] = []

    def __call__(self, request: dict) -> dict:
        self.calls.append(dict(request))
        if request.get("purpose") == "cross_check":
            return {"ok": True, "block": self.block, "input_tokens": 10, "output_tokens": 4, "text": "ok"}
        return {"ok": True, "text": self.text, "input_tokens": 20, "output_tokens": 8}


class TestGateway(unittest.TestCase):
    def setUp(self) -> None:
        self.roles = os.environ.get("PTT_META_AGENT_AGENT_ROLES_ENABLED")
        self.llm = os.environ.get("PTT_META_AGENT_LLM_ENABLED")
        self.key = os.environ.get("ANTHROPIC_API_KEY")
        os.environ["PTT_META_AGENT_LLM_ENABLED"] = "1"

    def tearDown(self) -> None:
        _restore("PTT_META_AGENT_AGENT_ROLES_ENABLED", self.roles)
        _restore("PTT_META_AGENT_LLM_ENABLED", self.llm)
        _restore("ANTHROPIC_API_KEY", self.key)

    def test_routing_prices_and_the_mock_never_dials_out(self) -> None:
        from ptt_meta.llm_gateway import choose_model, complete, default_transport, quote
        from ptt_meta.policy_params import policy_param

        source = (ROOT / "ptt_meta" / "llm_gateway.py").read_text(encoding="utf-8")
        self.assertNotIn("urlopen", source)
        self.assertNotIn("openai", source.lower())
        self.assertNotIn("anthropic.com", source)
        self.assertNotIn("meta_write", source)
        self.assertEqual(policy_param("agents.model_routing.provider").value, "anthropic")
        self.assertIsNone(policy_param("agents.model_routing.fallback_provider").value)
        self.assertEqual(choose_model("report"), ("claude-haiku-5-5", "light"))
        self.assertEqual(choose_model("analysis"), ("claude-sonnet-5-5", "strong"))
        self.assertEqual(choose_model("analysis", "R4"), ("claude-opus-5-5", "strong_hard"))
        self.assertEqual(choose_model("analysis", "R1"), ("claude-sonnet-5-5", "strong"))
        haiku_low, _warn = quote("claude-haiku-5-5", 1000, 0)
        self.assertEqual(haiku_low, Decimal("0.0001"))
        haiku_high, high_warn = quote("claude-haiku-5-5", 100001, 0, cache_read_tokens=1000)
        self.assertEqual(haiku_high, Decimal("100001") * Decimal("0.50") / Decimal("1000000") + Decimal("0.0005"))
        self.assertIn("cache_read_missing_used_input", high_warn)
        sonnet_cache, sonnet_warn = quote("claude-sonnet-5-5", 0, 0, cache_read_tokens=1_000_000)
        self.assertEqual(sonnet_cache, Decimal("0.10"))
        self.assertEqual(sonnet_warn, [])
        os.environ.pop("ANTHROPIC_API_KEY", None)
        self.assertEqual(default_transport({})["reason"], "anthropic_api_key_missing")
        os.environ["ANTHROPIC_API_KEY"] = "test-key-not-real"
        denied = complete(
            task="report",
            prompt="Có 3 leads.",
            facts=FACTS,
            gates=GATES,
            _test_ledger={"spent": dict(ZERO), "rows": []},
            input_tokens=20,
            output_tokens_estimate=8,
        )
        self.assertEqual(denied["reason"], "live_transport_disabled")
        self.assertNotIn("test-key-not-real", str(denied))
        mock = MockTransport()
        os.environ["PTT_META_AGENT_LLM_ENABLED"] = "0"
        skipped = complete(task="report", prompt="Có 3 leads.", transport=mock, _test_ledger={"spent": dict(ZERO), "rows": []}, input_tokens=20)
        self.assertEqual(skipped["reason"], "llm_disabled")
        self.assertEqual(mock.calls, [])
        os.environ["PTT_META_AGENT_LLM_ENABLED"] = "1"
        image = complete(task="image", prompt="x", transport=mock, _test_ledger={"spent": dict(ZERO), "rows": []}, input_tokens=1)
        self.assertEqual(image["reason"], "media_not_configured")
        self.assertEqual(mock.calls, [])
        huge = complete(task="report", prompt="x", transport=mock, _test_ledger={"spent": dict(ZERO), "rows": []}, input_tokens=100001, output_tokens_estimate=1)
        self.assertEqual(huge["reason"], "light_context_exceeded")
        self.assertEqual(huge["text"], "Nội dung vượt giới hạn ngữ cảnh của mô hình nhẹ.")
        self.assertNotEqual(huge["text"], "Số liệu chưa khớp nguồn đã kiểm. Không dùng bản này.")
        self.assertEqual(mock.calls, [])
        from ptt_meta.policy_params import STATUS_MD

        self.assertEqual(policy_param("llm.cap_timezone").status, STATUS_MD)
        self.assertEqual(policy_param("llm.cap_timezone").source, "MĐ đề xuất, chờ owner xác nhận")
        self.assertEqual(policy_param("llm.strong_hard_risk_tiers").status, STATUS_MD)
        bare = complete(task="report", prompt="Có 3 leads.", input_tokens=20, output_tokens_estimate=8)
        self.assertEqual(bare["reason"], "ledger_required")

    def test_max_tokens_caps_the_reply_and_cross_check_shares_the_task_budget(self) -> None:
        from ptt_meta.llm_gateway import complete

        class Over(MockTransport):
            def __call__(self, request: dict) -> dict:
                self.calls.append(dict(request))
                return {"ok": True, "text": "Có 3 leads.", "input_tokens": 1000, "output_tokens": 10000}

        ledger: dict = {"spent": dict(ZERO), "rows": []}
        over = Over()
        blocked = complete(
            task="report",
            prompt="Có 3 leads.",
            facts=FACTS,
            gates=GATES,
            transport=over,
            _test_ledger=ledger,
            input_tokens=1000,
            output_tokens_estimate=10,
            risk_tier="R1",
        )
        self.assertEqual(blocked["reason"], "max_tokens")
        self.assertEqual(over.calls[0]["max_tokens"], 10)
        self.assertEqual(blocked["text"], "Câu trả lời vượt số token đã giới hạn.")
        posted = [row for row in ledger["rows"] if row["status"] == "posted"]
        self.assertTrue(posted)
        self.assertIn("actual_over_reserve", posted[-1]["warning"])
        self.assertGreater(posted[-1]["cost"], ledger["rows"][0]["cost"])
        broke = MockTransport()
        unfunded = complete(
            task="analysis",
            prompt="x",
            facts=FACTS,
            gates=GATES,
            transport=broke,
            _test_ledger={"spent": dict(ZERO), "rows": []},
            input_tokens=125_000,
            output_tokens_estimate=8,
            risk_tier="R4",
        )
        self.assertEqual(unfunded["reason"], "cross_check_unfunded")
        self.assertEqual(broke.calls, [])
        shared: dict = {"spent": dict(ZERO), "rows": []}
        cross = MockTransport("Có 3 leads.", block=True)
        checked = complete(
            task="analysis",
            prompt="x",
            facts=FACTS,
            gates=GATES,
            transport=cross,
            _test_ledger=shared,
            input_tokens=20,
            output_tokens_estimate=8,
            risk_tier="R4",
        )
        self.assertEqual(checked["reason"], "llm_cross_check")
        self.assertEqual(cross.calls[-1]["purpose"], "cross_check")
        self.assertIn("max_tokens", cross.calls[-1])
        tasks = [row["task"] for row in shared["rows"]]
        self.assertIn("cross_check", tasks)
        self.assertLessEqual(sum(row["cost"] for row in shared["rows"] if row["cost"] > 0 and row["status"] == "posted"), Decimal("0.50") + Decimal("0.01"))

    def test_output_is_masked_verified_and_a_cross_check_cannot_pass_a_block(self) -> None:
        from ptt_meta.agent_roles import TEMPLATE, run_role
        from ptt_meta.llm_gateway import cap_decision, complete

        records: list[str] = []

        class Grab(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                records.append(record.getMessage())

        handler = Grab()
        logger = logging.getLogger("ptt_meta.llm_gateway")
        logger.addHandler(handler)
        logger.setLevel(logging.INFO)
        try:
            mock = MockTransport()
            clean = complete(
                task="report",
                prompt="Báo cáo lead@example.com có 3 leads.",
                facts=FACTS,
                gates=GATES,
                transport=mock,
                _test_ledger={"spent": dict(ZERO), "rows": []},
                input_tokens=20,
                output_tokens_estimate=8,
                risk_tier="R1",
            )
            self.assertTrue(clean["ok"])
            self.assertEqual(clean["model"], "claude-haiku-5-5")
            self.assertEqual(mock.calls[0]["model"], "claude-haiku-5-5")
            self.assertIn("[email]", mock.calls[0]["prompt"])
            self.assertNotIn("lead@example.com", mock.calls[0]["prompt"])
            self.assertTrue(records)
            self.assertNotIn("lead@example.com", "\n".join(records))
            bad = MockTransport("Có 4 leads.", block=False)
            blocked = complete(
                task="analysis",
                prompt="x",
                facts=FACTS,
                gates=GATES,
                transport=bad,
                _test_ledger={"spent": dict(ZERO), "rows": []},
                input_tokens=20,
                output_tokens_estimate=8,
                risk_tier="R4",
            )
            self.assertFalse(blocked["ok"])
            self.assertEqual(blocked["text"], TEMPLATE)
            self.assertNotIn("4", blocked["text"])
            self.assertEqual([call["purpose"] for call in bad.calls], ["primary"])
            added = MockTransport("Có 3 leads.", block=True)
            cross = complete(
                task="analysis",
                prompt="x",
                facts=FACTS,
                gates=GATES,
                transport=added,
                _test_ledger={"spent": dict(ZERO), "rows": []},
                input_tokens=20,
                output_tokens_estimate=8,
                risk_tier="R4",
            )
            self.assertEqual(cross["reason"], "llm_cross_check")
            self.assertFalse(cross["ok"])
            self.assertEqual(added.calls[-1]["purpose"], "cross_check")
            self.assertEqual(added.calls[-1]["model"], "claude-opus-5-5")
            warned = cap_decision({**ZERO, "tenant_day": Decimal("2.00")}, Decimal("0.10"), usage="background")
            self.assertTrue(warned["warn"])
            self.assertFalse(warned["light_only"])
            light = cap_decision({**ZERO, "tenant_day": Decimal("2.60")}, Decimal("0.10"), usage="background")
            self.assertTrue(light["light_only"])
            stopped = cap_decision({**ZERO, "platform_day": Decimal("49")}, Decimal("1"), usage="background")
            self.assertTrue(stopped["blocked"])
            self.assertEqual(stopped["reason"], "cb-06")
            tenant_ok = cap_decision({**ZERO, "tenant_day": Decimal("0")}, Decimal("0.10"), usage="background")
            self.assertFalse(tenant_ok["blocked"])
            unmapped = complete(
                task="report",
                prompt="x",
                usage="chat",
                role_name="client",
                transport=MockTransport(),
                _test_ledger={"spent": dict(ZERO), "rows": []},
                input_tokens=10,
                output_tokens_estimate=1,
            )
            self.assertEqual(unmapped["reason"], "role_unmapped")
            os.environ["PTT_META_AGENT_AGENT_ROLES_ENABLED"] = "1"
            executor = run_role("Executor")
            self.assertEqual(executor["reason"], "executor_gd2_no_tools")
            self.assertFalse(executor["writes_meta"])
        finally:
            logger.removeHandler(handler)

    def test_caps_are_atomic_and_a_chat_role_does_not_bill_a_background_agent(self) -> None:
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL")
        if not url:
            self.skipTest("no test database")
        import psycopg2

        from ptt_meta.llm_gateway import complete

        conn = psycopg2.connect(url)
        conn.autocommit = True
        sql = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-llm.sql").read_text(encoding="utf-8")
        try:
            with conn.cursor() as cur:
                _apply(cur, sql)
                cur.execute(
                    """
                    INSERT INTO meta_llm_spend (
                        id, tenant_id, client_id, user_id, role_name, task_name, model_name,
                        usage_kind, input_tokens, output_tokens, cost_usd, period_day, period_month, status
                    ) VALUES (
                        %s::uuid, %s::uuid, %s::uuid, 'user-1', 'approver', 'report', 'claude-haiku-5-5',
                        'chat', 1, 1, 5.00, DATE '2026-12-14', DATE '2026-12-01', 'posted'
                    )
                    """,
                    ("00000000-0000-4000-8000-0000000000d1", TENANT, CLIENT),
                )
                cur.execute(
                    """
                    INSERT INTO meta_llm_platform_spend (period_kind, period_start, cost_usd)
                    VALUES ('day', DATE '2026-12-14', 5.00), ('month', DATE '2026-12-01', 5.00)
                    """
                )
            moment = datetime(2026, 12, 15, 10, 0, tzinfo=ZoneInfo("Asia/Ho_Chi_Minh"))
            mock = MockTransport()
            chat = complete(
                task="report",
                prompt="Có 3 leads.",
                facts=FACTS,
                gates=GATES,
                usage="chat",
                role_name="approver",
                user_id="user-1",
                transport=mock,
                conn=conn,
                tenant_id=TENANT,
                client_id=CLIENT,
                input_tokens=20,
                output_tokens_estimate=8,
                now=moment,
                risk_tier="R1",
            )
            self.assertEqual(chat["reason"], "cb-06")
            self.assertEqual(mock.calls, [])
            background = complete(
                task="report",
                prompt="Có 3 leads.",
                facts=FACTS,
                gates=GATES,
                usage="background",
                role_name="Reporter",
                user_id="user-1",
                transport=mock,
                conn=conn,
                tenant_id=TENANT,
                client_id=CLIENT,
                input_tokens=20,
                output_tokens_estimate=8,
                now=moment,
                risk_tier="R1",
            )
            self.assertTrue(background["ok"])
            self.assertEqual(background["model"], "claude-haiku-5-5")
            with conn.cursor() as cur:
                cur.execute("DELETE FROM meta_llm_spend WHERE tenant_id = %s::uuid", (TENANT,))
                cur.execute("DELETE FROM meta_llm_platform_spend")
                cur.execute(
                    """
                    INSERT INTO meta_llm_spend (
                        id, tenant_id, client_id, user_id, role_name, task_name, model_name,
                        usage_kind, input_tokens, output_tokens, cost_usd, period_day, period_month, status
                    ) VALUES (
                        %s::uuid, %s::uuid, %s::uuid, 'seed', 'Reporter', 'analysis', 'claude-sonnet-5-5',
                        'background', 1, 1, 2.20, DATE '2026-12-15', DATE '2026-12-01', 'posted'
                    )
                    """,
                    ("00000000-0000-4000-8000-0000000000d2", TENANT, CLIENT),
                )
                cur.execute(
                    """
                    INSERT INTO meta_llm_platform_spend (period_kind, period_start, cost_usd)
                    VALUES ('day', DATE '2026-12-15', 2.20), ('month', DATE '2026-12-01', 2.20)
                    """
                )
            results: list[str] = []
            barrier = threading.Barrier(2)

            def writer() -> None:
                own = psycopg2.connect(url)
                own.autocommit = True
                barrier.wait()
                def same_cost(request: dict) -> dict:
                    del request
                    return {"ok": True, "text": "Có 3 leads.", "input_tokens": 200_000, "output_tokens": 0}

                outcome = complete(
                    task="analysis",
                    prompt="Có 3 leads.",
                    facts=FACTS,
                    gates=GATES,
                    usage="background",
                    role_name="Analyst",
                    user_id="worker",
                    transport=same_cost,
                    conn=own,
                    tenant_id=TENANT,
                    client_id=CLIENT,
                    input_tokens=200_000,
                    output_tokens_estimate=0,
                    now=moment,
                    risk_tier="R1",
                    cross_check=False,
                )
                results.append("ok" if outcome["ok"] else str(outcome["reason"]))
                own.close()

            threads = [threading.Thread(target=writer), threading.Thread(target=writer)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(5)
            self.assertEqual(sorted(results), ["cb-06", "ok"])
        finally:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM meta_llm_spend WHERE tenant_id = %s::uuid", (TENANT,))
                cur.execute("DELETE FROM meta_llm_platform_spend")
                down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-llm.down.sql").read_text(encoding="utf-8")
                _apply(cur, down)
            conn.close()


def _restore(name: str, previous: str | None) -> None:
    if previous is None:
        os.environ.pop(name, None)
    else:
        os.environ[name] = previous


def _apply(cur, sql: str) -> None:
    chunk: list[str] = []
    for line in sql.splitlines():
        stripped = line.strip()
        if stripped.startswith("--") and not chunk:
            continue
        chunk.append(line)
        text = "\n".join(chunk)
        if text.count("$$") % 2 == 0 and stripped.endswith(";"):
            if text.strip():
                cur.execute(text)
            chunk = []
    tail = "\n".join(chunk).strip()
    if tail:
        cur.execute(tail)


if __name__ == "__main__":
    unittest.main()
