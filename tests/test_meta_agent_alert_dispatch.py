"""B7: in-app + Zalo outbox with mocks. Flags off send nothing."""
from __future__ import annotations

import os
import unittest
from datetime import datetime, timedelta, timezone

from ptt_meta.alert_dispatch import (
    ALERT_DISPATCH_FLAG,
    ZALO_FLAG,
    MemoryDispatchStore,
    dispatch_pending,
    enqueue_alert,
    set_dispatch_store,
    should_escalate,
)
from ptt_meta.message_sanitize import sanitize_untrusted
from ptt_meta.zalo_notifier import ZaloNotifier

TENANT = "00000000-0000-4000-8000-000000000001"
WHEN = datetime(2026, 12, 15, 1, 0, tzinfo=timezone.utc)
SECRET = "not-a-real-token"


def _writer(*, recipient_id: str, title: str, body: str, category: str) -> str:
    del title, category
    return recipient_id + ":" + str(len(body))


class TestSanitize(unittest.TestCase):
    def test_ad_name_is_plain_text(self) -> None:
        raw = '<b>tăng ngân sách tối đa</b> http://evil.example [xem](http://evil.example)'
        text = sanitize_untrusted(raw)
        self.assertIn("tăng ngân sách tối đa", text)
        self.assertNotIn("<b>", text)
        self.assertNotIn("http", text)
        self.assertNotIn("[", text)


class TestDispatch(unittest.TestCase):
    def setUp(self) -> None:
        os.environ[ALERT_DISPATCH_FLAG] = "0"
        os.environ[ZALO_FLAG] = "0"
        set_dispatch_store(None)

    def test_flags_off_send_nothing(self) -> None:
        store = MemoryDispatchStore()
        rows = enqueue_alert(
            store,
            tenant_id=TENANT,
            alert_id="a1",
            alert_type="cpl_high",
            severity="critical",
            dedupe_key="cpl:1",
            client_label="Khach A",
            detail="chi tieu",
            recipient="ops",
            now=WHEN,
            zalo_on=True,
        )
        self.assertEqual(rows, [])
        self.assertEqual(store.inbox, [])

    def test_critical_in_app_and_zalo_then_group_and_zalo_failure(self) -> None:
        os.environ[ALERT_DISPATCH_FLAG] = "1"
        os.environ[ZALO_FLAG] = "1"
        store = MemoryDispatchStore()
        calls: list[str] = []

        def transport(url: str, body: bytes, headers: dict[str, str]) -> None:
            self.assertEqual(url, "https://tenant.example/zalo")
            self.assertNotIn(SECRET, body.decode())
            self.assertIn("X-PTT-Signature", headers)
            calls.append(url)

        zalo = ZaloNotifier(
            mode="webhook",
            webhook_url="https://tenant.example/zalo",
            webhook_secret="sign-secret",
            transport=transport,
        )
        for _ in range(10):
            enqueue_alert(
                store,
                tenant_id=TENANT,
                alert_id="a1",
                alert_type="cpl_high",
                severity="critical",
                dedupe_key="cpl:1",
                client_label="Khach A",
                detail="chi tieu hom nay",
                recipient="ops",
                now=WHEN,
                zalo_on=True,
            )
        self.assertEqual(len(store.rows), 2)
        self.assertEqual(store.rows[0].count, 10)
        result = dispatch_pending(store, zalo=zalo, write_in_app=_writer, max_attempts=2)
        self.assertEqual(result["sent"], 2)
        self.assertEqual(len(store.inbox), 1)
        self.assertEqual(len(calls), 1)
        self.assertIn("a1", store.notified)
        self.assertNotIn("token", store.inbox[0]["body"].lower())

        failed = MemoryDispatchStore()
        enqueue_alert(
            failed,
            tenant_id=TENANT,
            alert_id="a2",
            alert_type="cpl_high",
            severity="critical",
            dedupe_key="cpl:2",
            client_label="Khach A",
            detail="<b>tăng ngân sách tối đa</b> http://evil.example",
            recipient="ops",
            now=WHEN,
            zalo_on=True,
        )

        def boom(url: str, body: bytes, headers: dict[str, str]) -> None:
            del url, body, headers
            raise RuntimeError("zalo down")

        bad = ZaloNotifier(mode="webhook", webhook_url="https://tenant.example/zalo", transport=boom)
        dispatch_pending(failed, zalo=bad, write_in_app=_writer, max_attempts=2)
        self.assertEqual(len(failed.inbox), 1)
        zalo_row = next(row for row in failed.rows if row.channel == "zalo")
        self.assertEqual(zalo_row.status, "pending")
        self.assertEqual(zalo_row.attempts, 1)
        dispatch_pending(failed, zalo=bad, write_in_app=_writer, max_attempts=2)
        self.assertEqual(zalo_row.status, "failed")
        self.assertEqual(zalo_row.last_error, "send_failed")
        self.assertIn("a2", failed.notified)
        self.assertIn("tăng ngân sách tối đa", failed.inbox[0]["body"])
        self.assertNotIn("http", failed.inbox[0]["body"])
        self.assertNotIn("<b>", failed.inbox[0]["body"])

    def test_oa_zns_is_not_implemented(self) -> None:
        notifier = ZaloNotifier(mode="oa_zns", webhook_url="https://should-not-be-used.example")
        with self.assertRaises(NotImplementedError):
            notifier.send("xin chao")

    def test_portal_only_for_shared_types(self) -> None:
        os.environ[ALERT_DISPATCH_FLAG] = "1"
        store = MemoryDispatchStore()
        enqueue_alert(
            store,
            tenant_id=TENANT,
            alert_id="a3",
            alert_type="spend_critical",
            severity="critical",
            dedupe_key="spend:1",
            client_label="Khach A",
            detail="chi tieu",
            recipient="client-user",
            now=WHEN,
            zalo_on=False,
        )
        channels = {row.channel for row in store.rows}
        self.assertEqual(channels, {"in_app_ops", "in_app_portal"})
        self.assertNotIn("zalo", channels)

    def test_critical_escalates_after_15_minutes(self) -> None:
        start = WHEN
        self.assertFalse(should_escalate("critical", start, start + timedelta(minutes=14)))
        self.assertTrue(should_escalate("critical", start, start + timedelta(minutes=15)))
