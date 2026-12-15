"""Extra audit rules stay quiet until the flag is on. The PDF drops contact data."""
from __future__ import annotations

import os
import unittest

from ptt_meta.audit_rules import audit_public_lines, evaluate_rules
from ptt_meta.report_export import build_audit_pdf


class TestFullAudit(unittest.TestCase):
    def test_flag_off_keeps_gd1_rules_and_flag_on_reports_unset_thresholds(self) -> None:
        snapshot = {
            "account_spend": 0,
            "pixels": [{"id": "px"}],
            "capi_enabled": True,
            "primary_event": "LEAD",
            "adsets": [
                {"id": "a1", "status": "active", "optimization_event": "PURCHASE", "custom_audience_id": "aud-1", "ads_count": 1, "spend": 0},
                {"id": "a2", "status": "active", "optimization_event": "LEAD", "custom_audience_id": "aud-1", "ads_count": 3, "spend": 0},
            ],
            "campaigns": [
                {"id": "c1", "objective": "OUTCOME_LEADS", "countries": ["VN"], "spend": 0, "mapped": True},
                {"id": "c2", "objective": "OUTCOME_LEADS", "countries": ["VN"], "spend": 0, "mapped": True},
            ],
            "ads": [],
        }
        previous = os.environ.get("PTT_META_AGENT_AUDIT_FULL_ENABLED")
        try:
            os.environ["PTT_META_AGENT_AUDIT_FULL_ENABLED"] = "0"
            os.environ["PTT_META_AGENT_AUDIT_RULES_ENABLED"] = "1"
            off = {row["code"] for row in evaluate_rules(snapshot)}
            self.assertNotIn("AUD-03", off)
            os.environ["PTT_META_AGENT_AUDIT_FULL_ENABLED"] = "1"
            on = evaluate_rules(snapshot)
            codes = {row["code"] for row in on}
            self.assertIn("AUD-03", codes)
            self.assertIn("AUD-06", codes)
            self.assertIn("AUD-07", codes)
            self.assertIn("AUD-15", codes)
            for code in ("AUD-10", "AUD-11", "AUD-17", "AUD-22"):
                self.assertTrue(any(row["code"] == code and row["evidence"] == "chưa cấu hình" for row in on))
        finally:
            if previous is None:
                os.environ.pop("PTT_META_AGENT_AUDIT_FULL_ENABLED", None)
            else:
                os.environ["PTT_META_AGENT_AUDIT_FULL_ENABLED"] = previous

    def test_pdf_drops_phone_email_and_lead_name(self) -> None:
        findings = [
            {
                "code": "AUD-04",
                "severity": "high",
                "object_id": "ad-1",
                "evidence": "Lien he 0903123456 va lead@example.com",
                "lead_name": "Nguyen Van A",
                "phone": "0903123456",
                "email": "lead@example.com",
            }
        ]
        lines = audit_public_lines(findings)
        blob = " ".join(lines)
        self.assertNotIn("0903123456", blob)
        self.assertNotIn("lead@example.com", blob)
        self.assertNotIn("Nguyen Van A", blob)
        pdf, _name = build_audit_pdf(findings)
        raw = pdf.getvalue()
        self.assertNotIn(b"0903123456", raw)
        self.assertNotIn(b"lead@example.com", raw)
        self.assertNotIn(b"Nguyen Van A", raw)


if __name__ == "__main__":
    unittest.main()
