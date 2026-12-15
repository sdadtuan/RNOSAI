"""B12 seasonality, handoff, and freshness. No network."""
from __future__ import annotations

import os
import unittest
from datetime import date, datetime, timedelta, timezone

from ptt_meta.alert_dispatch import MemoryDispatchStore
from ptt_meta.anomaly import attach_seasonality
from ptt_meta.freshness import check_action_freshness
from ptt_meta.handoff import HANDOFF_FLAG, note_sync_errors, open_handoff
from ptt_meta.seasonality import SEASONALITY_FLAG, add_entry, default_calendar


WHEN = datetime(2026, 12, 15, 12, 0, tzinfo=timezone.utc)
DAY = date(2026, 12, 15)


class TestSeasonality(unittest.TestCase):
    def tearDown(self) -> None:
        os.environ.pop(SEASONALITY_FLAG, None)

    def test_calendar_starts_empty(self) -> None:
        self.assertEqual(default_calendar(), [])

    def test_marked_day_is_labelled_without_changing_a_short_history(self) -> None:
        os.environ[SEASONALITY_FLAG] = "1"
        calendar: list = []
        add_entry(
            calendar,
            tenant_id="t",
            date_from=date(2026, 12, 14),
            date_to=date(2026, 12, 16),
            label="dot khuyen mai",
            expected_effect="tang",
            factor=2,
        )
        marked = attach_seasonality(
            {"code": "spend_spike"},
            on_date=DAY,
            calendar=calendar,
            history_days=10,
            threshold=50,
        )
        self.assertEqual(marked["season_label"], "ngày lễ/mùa vụ")
        self.assertEqual(marked["threshold"], 50)
        self.assertFalse(marked["compared_to_baseline"])
        long = attach_seasonality(
            {"code": "spend_spike"},
            on_date=DAY,
            calendar=calendar,
            history_days=365,
            threshold=50,
        )
        self.assertEqual(long["threshold"], 100)
        self.assertTrue(long["compared_to_baseline"])

    def test_flag_off_keeps_the_old_threshold(self) -> None:
        os.environ[SEASONALITY_FLAG] = "0"
        calendar = [
            {
                "date_from": DAY,
                "date_to": DAY,
                "label": "dot",
                "factor": 9,
            }
        ]
        same = attach_seasonality({"code": "spend_spike"}, on_date=DAY, calendar=calendar, history_days=400, threshold=50)
        self.assertIsNone(same["season_label"])
        self.assertEqual(same["threshold"], 50)


class TestHandoff(unittest.TestCase):
    def tearDown(self) -> None:
        os.environ.pop(HANDOFF_FLAG, None)

    def test_three_sync_errors_make_one_handoff(self) -> None:
        os.environ[HANDOFF_FLAG] = "1"
        store: list = []
        box = MemoryDispatchStore()
        streaks: dict[str, int] = {}
        args = {"store": store, "box": box, "streaks": streaks, "tenant_id": "t", "ad_account_id": "act"}
        self.assertIsNone(note_sync_errors(failed=True, **args))
        self.assertIsNone(note_sync_errors(failed=True, **args))
        created = note_sync_errors(failed=True, **args)
        self.assertEqual(created["reason_code"], "api_error_repeated")
        again = note_sync_errors(failed=True, **args)
        self.assertIs(again, created)
        self.assertEqual(len(store), 1)
        self.assertEqual(len(box.rows), 2)
        self.assertEqual({row.channel for row in box.rows}, {"in_app_ops", "zalo"})

    def test_flag_off_does_not_open(self) -> None:
        os.environ[HANDOFF_FLAG] = "0"
        store: list = []
        box = MemoryDispatchStore()
        self.assertIsNone(
            open_handoff(store, box, tenant_id="t", ad_account_id="act", reason_code="rate_limited")
        )
        self.assertEqual(store, [])


class TestFreshness(unittest.TestCase):
    def test_pass_and_stale_by_action(self) -> None:
        with self.assertLogs("ptt_meta.freshness", level="INFO") as logs:
            fresh = check_action_freshness("protective", WHEN - timedelta(minutes=30), WHEN)
            stale = check_action_freshness("budget_change", WHEN - timedelta(minutes=31), WHEN)
            creative = check_action_freshness("structure_or_creative", WHEN - timedelta(minutes=1440), WHEN)
            old = check_action_freshness("structure_or_creative", WHEN - timedelta(minutes=1441), WHEN)
        self.assertEqual(fresh["verdict"], "PASS")
        self.assertEqual(stale["verdict"], "STALE")
        self.assertEqual(creative["verdict"], "PASS")
        self.assertEqual(old["verdict"], "STALE")
        self.assertFalse(fresh["blocks"])
        self.assertFalse(stale["blocks"])
        self.assertTrue(any("verdict=STALE" in line for line in logs.output))
        self.assertTrue(any("blocks=0" in line for line in logs.output))
