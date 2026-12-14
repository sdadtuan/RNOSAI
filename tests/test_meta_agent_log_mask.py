"""Token and PII must not survive masking or a log line."""
from __future__ import annotations

import io
import logging
import unittest

from ptt_meta.log_mask import MaskingLogFilter, mask_text, mask_value

FAKE_EMAIL = "khach.test.a" + "@example.com"
FAKE_PHONE = "090" + "0000001"
FAKE_PHONE_INTL = "+84" + "900000001"
FAKE_TOKEN = "EAA" + "fakeTokenForTestOnly"
FAKE_SK = "sk" + "-fakeTestKeyOnly"
FAKE_BEARER = "Bearer " + "fake.jwt-test"
FAKE_SECRET = "not-a-real-secret"
FAKE_KEY = (
    "-----BEGIN "
    + "PRIVATE KEY-----\nFAKE-NOT-A-KEY\n-----END "
    + "PRIVATE KEY-----"
)


class TestLogMask(unittest.TestCase):
    def test_leaves_fixture_ids_alone(self) -> None:
        raw = "Khach Test A act_000001"
        self.assertEqual(mask_text(raw), raw)

    def test_masks_email_phone_and_tokens(self) -> None:
        raw = f"{FAKE_EMAIL} {FAKE_PHONE} {FAKE_PHONE_INTL} {FAKE_TOKEN} {FAKE_SK} {FAKE_BEARER}"
        masked = mask_text(raw)
        for secret in (FAKE_EMAIL, FAKE_PHONE, FAKE_PHONE_INTL, FAKE_TOKEN, FAKE_SK, "fake.jwt-test"):
            self.assertNotIn(secret, masked)
        self.assertIn("[email]", masked)
        self.assertIn("[phone]", masked)
        self.assertIn("[token]", masked)

    def test_masks_assignment_and_private_key(self) -> None:
        raw = f"access_token={FAKE_TOKEN}&fields=id password={FAKE_SECRET} {FAKE_KEY}"
        masked = mask_text(raw)
        self.assertNotIn(FAKE_TOKEN, masked)
        self.assertNotIn(FAKE_SECRET, masked)
        self.assertNotIn("FAKE-NOT-A-KEY", masked)
        self.assertIn("access_token=[redacted]", masked)
        self.assertIn("password=[redacted]", masked)
        self.assertIn("[private-key]", masked)
        self.assertIn("fields=id", masked)

    def test_masks_nested_payload(self) -> None:
        payload = {
            "actor": "Khach Test A",
            "note": FAKE_EMAIL,
            "nested": [{"phone": FAKE_PHONE, "n": 1, "ok": True}],
        }
        masked = mask_value(payload)
        self.assertEqual(masked["actor"], "Khach Test A")
        self.assertEqual(masked["note"], "[email]")
        self.assertEqual(masked["nested"][0]["phone"], "[phone]")
        self.assertEqual(masked["nested"][0]["n"], 1)
        self.assertIs(masked["nested"][0]["ok"], True)
        self.assertIsNone(mask_value(None))

    def test_log_filter_hides_secrets(self) -> None:
        logger = logging.getLogger("ptt_meta.test.log_mask")
        logger.setLevel(logging.INFO)
        logger.propagate = False
        buf = io.StringIO()
        handler = logging.StreamHandler(buf)
        log_filter = MaskingLogFilter()
        logger.addFilter(log_filter)
        logger.addHandler(handler)
        try:
            logger.info("lead %s token %s", FAKE_EMAIL, FAKE_TOKEN)
            text = buf.getvalue()
        finally:
            logger.removeHandler(handler)
            logger.removeFilter(log_filter)
        self.assertNotIn(FAKE_EMAIL, text)
        self.assertNotIn(FAKE_TOKEN, text)
        self.assertIn("[email]", text)
        self.assertIn("[token]", text)


if __name__ == "__main__":
    unittest.main()
