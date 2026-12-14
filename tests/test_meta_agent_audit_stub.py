"""Audit stub masks events and discards them until B4."""
from __future__ import annotations

import unittest

from ptt_meta.audit_stub import (
    AuditEvent,
    ListAuditSink,
    NullAuditSink,
    get_audit_sink,
    record_audit,
)

FAKE_EMAIL = "khach.test.a" + "@example.com"
FAKE_TOKEN = "EAA" + "fakeTokenForTestOnly"
FAKE_PHONE = "090" + "0000001"


class TestAuditStub(unittest.TestCase):
    def test_default_sink_is_null_and_does_not_log(self) -> None:
        self.assertIsInstance(get_audit_sink(), NullAuditSink)
        with self.assertNoLogs(level="DEBUG"):
            masked = record_audit(
                AuditEvent(
                    action="config.touch",
                    actor="tester",
                    object_ref="act_000001",
                    before={"note": FAKE_EMAIL, "token": FAKE_TOKEN},
                    after={"phone": FAKE_PHONE},
                )
            )
        self.assertEqual(masked.before, {"note": "[email]", "token": "[token]"})
        self.assertEqual(masked.after, {"phone": "[phone]"})
        rendered = str(masked)
        self.assertNotIn(FAKE_EMAIL, rendered)
        self.assertNotIn(FAKE_TOKEN, rendered)
        self.assertNotIn(FAKE_PHONE, rendered)

    def test_explicit_sink_stores_only_the_masked_copy(self) -> None:
        sink = ListAuditSink()
        original = AuditEvent(
            action="notify",
            actor=FAKE_EMAIL,
            object_ref="Khach Test A",
            tenant_id="tenant-test",
            before={"access_token": FAKE_TOKEN},
            request_id="req-1",
        )
        masked = record_audit(original, sink=sink)
        self.assertEqual(len(sink.events), 1)
        self.assertIs(sink.events[0], masked)
        self.assertEqual(masked.actor, "[email]")
        self.assertEqual(masked.object_ref, "Khach Test A")
        self.assertEqual(masked.before, {"access_token": "[token]"})
        self.assertEqual(original.actor, FAKE_EMAIL)
        self.assertNotIn(FAKE_TOKEN, repr(masked))


if __name__ == "__main__":
    unittest.main()
