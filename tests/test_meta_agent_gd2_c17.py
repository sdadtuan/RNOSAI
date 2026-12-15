"""C17: a narrative report falls back to the template when the model is wrong."""
from __future__ import annotations

import os
import unittest
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ZERO = {
    "platform_day": Decimal("0"),
    "platform_month": Decimal("0"),
    "tenant_day": Decimal("0"),
    "tenant_month": Decimal("0"),
}
SOURCE = {
    "client_label": "Khach A",
    "day_label": "15/12",
    "spend": 1000,
    "leads": 3,
    "currency": "VND",
    "what_changed": "Tạm dừng một nhóm",
    "why": "CPL cao hơn mục tiêu",
    "result": "chưa đủ dữ liệu",
    "next_step": "Người xem lại",
    "internal_note": "ghi chú nội bộ bí mật",
    "trust_score": 12,
    "llm_cost": 4,
    "other_clients": ["Khach B"],
}


class MockTransport:
    def __init__(self, text: str) -> None:
        self.text = text
        self.calls: list[dict] = []

    def __call__(self, request: dict) -> dict:
        self.calls.append(dict(request))
        return {"ok": True, "text": self.text, "input_tokens": 20, "output_tokens": 8}


class TestNarrative(unittest.TestCase):
    def setUp(self) -> None:
        self.narrative = os.environ.get("PTT_META_AGENT_NARRATIVE_REPORT_ENABLED")
        self.llm = os.environ.get("PTT_META_AGENT_LLM_ENABLED")
        self.digest = os.environ.get("PTT_META_AGENT_DIGEST_ENABLED")
        os.environ["PTT_META_AGENT_NARRATIVE_REPORT_ENABLED"] = "0"
        os.environ["PTT_META_AGENT_LLM_ENABLED"] = "0"
        os.environ["PTT_META_AGENT_DIGEST_ENABLED"] = "0"

    def tearDown(self) -> None:
        _restore("PTT_META_AGENT_NARRATIVE_REPORT_ENABLED", self.narrative)
        _restore("PTT_META_AGENT_LLM_ENABLED", self.llm)
        _restore("PTT_META_AGENT_DIGEST_ENABLED", self.digest)

    def test_template_hides_internal_data_and_a_bad_model_is_not_sent(self) -> None:
        from ptt_meta.narrative_report import customer_report

        source = (ROOT / "ptt_meta" / "narrative_report.py").read_text(encoding="utf-8")
        self.assertNotIn("urlopen", source)
        self.assertNotIn("zalo", source.lower())
        mock = MockTransport("Có 9 leads.")
        plain = customer_report(SOURCE, transport=mock, _test_ledger={"spent": dict(ZERO), "rows": []})
        self.assertEqual(plain["reason"], "narrative_disabled")
        self.assertFalse(plain["llm"])
        self.assertFalse(plain["sent"])
        self.assertEqual(plain["channels"], ())
        self.assertEqual(mock.calls, [])
        self.assertIn("Đã đổi gì", plain["text"])
        self.assertIn("Vì sao", plain["text"])
        self.assertIn("Kết quả", plain["text"])
        self.assertIn("Bước tiếp", plain["text"])
        self.assertNotIn("bí mật", plain["text"])
        self.assertNotIn("Khach B", plain["text"])
        self.assertNotIn("trust", plain["text"].casefold())
        os.environ["PTT_META_AGENT_NARRATIVE_REPORT_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_LLM_ENABLED"] = "1"
        bad = MockTransport("Có 9 leads. Trust score 12. Khach B.")
        blocked = customer_report(
            SOURCE,
            transport=bad,
            _test_ledger={"spent": dict(ZERO), "rows": []},
            input_tokens=20,
            output_tokens_estimate=8,
        )
        self.assertTrue(blocked["fallback"])
        self.assertFalse(blocked["llm"])
        self.assertFalse(blocked["sent"])
        self.assertNotIn("9", blocked["text"])
        self.assertNotIn("Khach B", blocked["text"])
        self.assertEqual(bad.calls[0]["model"], "claude-haiku-5-5")
        self.assertNotIn("bí mật", bad.calls[0]["prompt"])
        good = MockTransport("Có 3 leads và 1000 VND.")
        told = customer_report(
            SOURCE,
            transport=good,
            _test_ledger={"spent": dict(ZERO), "rows": []},
            input_tokens=20,
            output_tokens_estimate=8,
        )
        self.assertTrue(told["llm"])
        self.assertFalse(told["fallback"])
        self.assertFalse(told["sent"])
        self.assertEqual(told["text"], "Có 3 leads và 1000 VND.")


def _restore(name: str, previous: str | None) -> None:
    if previous is None:
        os.environ.pop(name, None)
    else:
        os.environ[name] = previous


if __name__ == "__main__":
    unittest.main()
