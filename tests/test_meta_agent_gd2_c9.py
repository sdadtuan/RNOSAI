"""Extra audit rules stay quiet until the flag is on. The PDF drops contact data."""
from __future__ import annotations

import os
import re
import unittest
from io import BytesIO

from ptt_meta.audit_rules import audit_public_lines, evaluate_rules
from ptt_meta.report_export import build_audit_pdf, build_meta_hub_pdf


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
        tail = "MÃ-CUỐI"
        findings[0]["evidence"] = ("Báo cáo tiếng Việt có dấu. " * 12) + tail
        pdf, _name = build_audit_pdf(findings)
        raw = pdf.getvalue()
        self.assertNotIn(b"0903123456", raw)
        self.assertNotIn(b"lead@example.com", raw)
        self.assertNotIn(b"Nguyen Van A", raw)
        self.assertRegex(raw, br"DejaVuSans|NotoSans")
        text = _pdf_text(raw)
        self.assertIn("Báo cáo tiếng Việt có dấu", text)
        self.assertIn(tail, text)
        self.assertNotIn("0903123456", text)
        self.assertNotIn("lead@example.com", text)
        self.assertNotIn("Nguyen Van A", text)
        hub, _hub_name = build_meta_hub_pdf({"summary": {}, "date_from": "2026-12-01", "date_to": "2026-12-15"})
        hub_text = _pdf_text(hub.getvalue())
        self.assertIn("Báo cáo", hub_text)


def _pdf_text(raw: bytes) -> str:
    try:
        from pypdf import PdfReader

        reader = PdfReader(BytesIO(raw))
        extracted = "\n".join(page.extract_text() or "" for page in reader.pages)
        if extracted.strip():
            return extracted
    except ImportError:
        pass
    import zlib

    inflated: list[bytes] = []
    for match in re.finditer(br"stream\r?\n(.*?)\r?\nendstream", raw, re.S):
        data = match.group(1)
        try:
            data = zlib.decompress(data)
        except zlib.error:
            continue
        inflated.append(data)
    parts: list[str] = []
    for data in inflated:
        for hex_match in re.finditer(br"<([0-9A-Fa-f\s]+)>", data):
            body = re.sub(br"\s+", b"", hex_match.group(1))
            if len(body) < 4 or len(body) % 4:
                continue
            try:
                decoded = bytes.fromhex(body.decode("ascii"))
            except ValueError:
                continue
            if decoded.startswith(b"\xfe\xff"):
                decoded = decoded[2:]
            parts.append(decoded.decode("utf-16-be", errors="ignore"))
    return "".join(parts)


if __name__ == "__main__":
    unittest.main()
