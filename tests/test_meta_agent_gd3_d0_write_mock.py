"""D0: MetaWriteMock enforces Meta's write limits on a virtual clock and never dials out."""
from __future__ import annotations

import itertools
import unittest
from datetime import datetime, timedelta, timezone

from ptt_meta.meta_write_mock import (
    E_APP_RATE_LIMIT,
    E_AUTH,
    E_BUDGET_CHANGE_LIMIT,
    E_CONFLICT,
    E_INVALID,
    E_KILL_K0,
    E_NOT_FOUND,
    E_RATE_LIMIT,
    E_SPEND_CAP_CHANGE_LIMIT,
    E_TIMEOUT,
    FakeClock,
    MetaWriteMock,
    MetaWriteRequest,
)
from tests.meta_agent_net_guard import block_outbound_network

ACT = "act_000001"
ACT2 = "act_000002"
ADSET = "adset-1"
START = datetime(2026, 12, 19, 10, 0, tzinfo=timezone.utc)
_keys = itertools.count(1)


def req(field: str, value, *, obj: str = ADSET, act: str = ACT, key: str | None = None, **kw) -> MetaWriteRequest:
    return MetaWriteRequest(key or f"k{next(_keys)}", act, obj, field, value, **kw)


class Base(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock(START)
        self.kill = False
        self.mock = MetaWriteMock(clock=self.clock, kill_k0=lambda: self.kill)
        self.mock.seed(ADSET, ACT, daily_budget=100_000, status="ACTIVE", name="A", url_tags="")
        self.mock.seed("adset-2", ACT, daily_budget=100_000)
        self.mock.seed(ACT, ACT, spend_cap=1_000_000)
        self.mock.seed("adset-b", ACT2, daily_budget=100_000)


class TestQps(Base):
    def test_100_mutations_per_second_per_app_and_account(self) -> None:
        for i in range(100):
            self.assertTrue(self.mock.write(req("name", f"n{i}")).ok, i)
        blocked = self.mock.write(req("name", "over"))
        self.assertEqual(blocked.error, E_RATE_LIMIT)
        self.assertEqual(blocked.code, 80004)
        self.assertFalse(blocked.applied)
        self.assertEqual(blocked.retry_after, START + timedelta(seconds=1))
        self.assertEqual(self.mock.objects[ADSET]["name"], "n99")

    def test_other_account_and_other_app_have_their_own_window(self) -> None:
        for i in range(100):
            self.mock.write(req("name", f"n{i}"))
        self.assertTrue(self.mock.write(req("daily_budget", 120_000, obj="adset-b", act=ACT2)).ok)
        other_app = MetaWriteMock(clock=self.clock, app_id="app-2", kill_k0=lambda: False)
        other_app.seed(ADSET, ACT, name="A")
        self.assertTrue(other_app.write(req("name", "x")).ok)

    def test_window_slides_after_one_second(self) -> None:
        for i in range(100):
            self.mock.write(req("name", f"n{i}"))
        self.clock.advance(milliseconds=999)
        self.assertEqual(self.mock.write(req("name", "x")).error, E_RATE_LIMIT)
        self.clock.advance(milliseconds=1)
        self.assertTrue(self.mock.write(req("name", "y")).ok)


class TestBudgetChanges(Base):
    def test_four_changes_per_hour_then_blocked_then_open_after_an_hour(self) -> None:
        for i in range(4):
            self.assertTrue(self.mock.write(req("daily_budget", 110_000 + i)).ok, i)
            self.clock.advance(minutes=10)
        fifth = self.mock.write(req("daily_budget", 200_000))
        self.assertEqual(fifth.error, E_BUDGET_CHANGE_LIMIT)
        self.assertEqual((fifth.code, fifth.subcode), (613, 4841018))
        self.assertEqual(fifth.retry_after, START + timedelta(hours=1))
        self.assertEqual(self.mock.objects[ADSET]["daily_budget"], 110_003)
        self.assertEqual(self.mock.write(req("lifetime_budget", 9_000_000)).error, E_BUDGET_CHANGE_LIMIT)
        self.clock.now = START + timedelta(minutes=59, seconds=59)
        self.assertEqual(self.mock.write(req("daily_budget", 200_000)).error, E_BUDGET_CHANGE_LIMIT)
        self.clock.now = START + timedelta(hours=1)
        self.assertTrue(self.mock.write(req("daily_budget", 200_000)).ok)

    def test_limit_is_per_ad_set_and_ignores_non_budget_fields(self) -> None:
        for i in range(4):
            self.mock.write(req("daily_budget", 110_000 + i))
        self.assertTrue(self.mock.write(req("daily_budget", 150_000, obj="adset-2")).ok)
        self.assertTrue(self.mock.write(req("status", "PAUSED")).ok)
        self.assertTrue(self.mock.write(req("name", "B")).ok)

    def test_rejected_change_does_not_use_the_quota(self) -> None:
        for _ in range(3):
            self.mock.write(req("daily_budget", 1, check_expected=True, expected=999))
        for i in range(4):
            self.assertTrue(self.mock.write(req("daily_budget", 110_000 + i)).ok)


class TestSpendCap(Base):
    def test_ten_changes_per_day_then_blocked_then_open_next_day(self) -> None:
        for i in range(10):
            self.assertTrue(self.mock.write(req("spend_cap", 2_000_000 + i, obj=ACT)).ok, i)
            self.clock.advance(minutes=30)
        eleventh = self.mock.write(req("spend_cap", 5_000_000, obj=ACT))
        self.assertEqual(eleventh.error, E_SPEND_CAP_CHANGE_LIMIT)
        self.assertEqual(eleventh.retry_after, datetime(2026, 12, 20, tzinfo=timezone.utc))
        self.clock.now = datetime(2026, 12, 19, 23, 59, 59, tzinfo=timezone.utc)
        self.assertEqual(self.mock.write(req("spend_cap", 5_000_000, obj=ACT)).error, E_SPEND_CAP_CHANGE_LIMIT)
        self.clock.now = datetime(2026, 12, 20, 0, 0, tzinfo=timezone.utc)
        self.assertTrue(self.mock.write(req("spend_cap", 5_000_000, obj=ACT)).ok)

    def test_day_follows_the_account_timezone(self) -> None:
        ict = timezone(timedelta(hours=7))
        mock = MetaWriteMock(clock=self.clock, account_tz=ict, kill_k0=lambda: False)
        mock.seed(ACT, ACT, spend_cap=1)
        self.clock.now = datetime(2026, 12, 19, 16, 0, tzinfo=timezone.utc)  # 23:00 ICT
        for i in range(10):
            self.assertTrue(mock.write(req("spend_cap", 10 + i, obj=ACT)).ok)
        self.assertEqual(mock.write(req("spend_cap", 99, obj=ACT)).error, E_SPEND_CAP_CHANGE_LIMIT)
        self.clock.now = datetime(2026, 12, 19, 17, 0, tzinfo=timezone.utc)  # 00:00 ICT next day
        self.assertTrue(mock.write(req("spend_cap", 99, obj=ACT)).ok)

    def test_spend_cap_only_on_the_account(self) -> None:
        self.assertEqual(self.mock.write(req("spend_cap", 10)).error, E_INVALID)


class TestIdempotencyAndPrecondition(Base):
    def test_precondition_mismatch_is_conflict_and_not_applied(self) -> None:
        result = self.mock.write(req("daily_budget", 150_000, check_expected=True, expected=90_000))
        self.assertEqual(result.error, E_CONFLICT)
        self.assertFalse(result.applied)
        self.assertEqual(result.before, 100_000)
        self.assertEqual(self.mock.objects[ADSET]["daily_budget"], 100_000)
        ok = self.mock.write(req("daily_budget", 150_000, check_expected=True, expected=100_000))
        self.assertTrue(ok.ok)
        self.assertEqual((ok.before, ok.after), (100_000, 150_000))

    def test_same_meta_call_key_is_applied_once(self) -> None:
        first = self.mock.write(req("daily_budget", 150_000, key="cr-1:step-1"))
        self.mock.objects[ADSET]["daily_budget"] = 140_000  # someone else changed it after us
        again = self.mock.write(req("daily_budget", 150_000, key="cr-1:step-1"))
        self.assertTrue(first.ok and again.ok)
        self.assertFalse(first.replayed)
        self.assertTrue(again.replayed)
        self.assertEqual(self.mock.objects[ADSET]["daily_budget"], 140_000)
        for _ in range(10):
            self.mock.write(req("daily_budget", 150_000, key="cr-1:step-1"))
        for i in range(3):
            self.assertTrue(self.mock.write(req("daily_budget", 160_000 + i)).ok)
        self.assertEqual(self.mock.write(req("daily_budget", 1)).error, E_BUDGET_CHANGE_LIMIT)

    def test_missing_key_is_refused(self) -> None:
        self.assertEqual(self.mock.write(req("name", "x", key=" ")).error, E_INVALID)


class TestFaultsAndKill(Base):
    def test_injected_faults(self) -> None:
        cases = {
            "613/4841018": (E_BUDGET_CHANGE_LIMIT, 613, 4841018),
            "80004": (E_RATE_LIMIT, 80004, None),
            "4": (E_APP_RATE_LIMIT, 4, None),
            "E_AUTH": (E_AUTH, 190, None),
            "timeout": (E_TIMEOUT, None, None),
        }
        for name, expected in cases.items():
            self.mock.inject_fault(name)
            result = self.mock.write(req("name", name))
            self.assertEqual((result.error, result.code, result.subcode), expected, name)
            self.assertFalse(result.applied)
        self.assertEqual(self.mock.objects[ADSET]["name"], "A")
        self.assertTrue(self.mock.write(req("name", "after")).ok)
        with self.assertRaises(ValueError):
            self.mock.inject_fault("500")

    def test_fault_targets_one_object_and_repeats(self) -> None:
        self.mock.inject_fault("80004", times=2, object_id="adset-2")
        self.assertTrue(self.mock.write(req("name", "x")).ok)
        self.assertEqual(self.mock.write(req("daily_budget", 1, obj="adset-2")).error, E_RATE_LIMIT)
        self.assertEqual(self.mock.write(req("daily_budget", 1, obj="adset-2")).error, E_RATE_LIMIT)
        self.assertTrue(self.mock.write(req("daily_budget", 1, obj="adset-2")).ok)

    def test_timeout_after_apply_is_found_by_replay(self) -> None:
        self.mock.inject_fault("timeout", applied=True)
        lost = self.mock.write(req("daily_budget", 150_000, key="cr-2"))
        self.assertEqual(lost.error, E_TIMEOUT)
        self.assertEqual(self.mock.objects[ADSET]["daily_budget"], 150_000)
        replay = self.mock.write(req("daily_budget", 150_000, key="cr-2"))
        self.assertTrue(replay.ok and replay.replayed and replay.applied)

    def test_timeout_before_apply_can_be_retried(self) -> None:
        self.mock.inject_fault("timeout", applied=False)
        self.assertEqual(self.mock.write(req("daily_budget", 150_000, key="cr-3")).error, E_TIMEOUT)
        retry = self.mock.write(req("daily_budget", 150_000, key="cr-3"))
        self.assertTrue(retry.ok)
        self.assertFalse(retry.replayed)

    def test_kill_k0_refuses_every_write(self) -> None:
        self.kill = True
        for field, value, obj in (("daily_budget", 1, ADSET), ("status", "PAUSED", ADSET), ("spend_cap", 5, ACT)):
            self.assertEqual(self.mock.write(req(field, value, obj=obj)).error, E_KILL_K0)
        self.assertEqual(self.mock.objects[ADSET]["status"], "ACTIVE")
        self.kill = False
        self.assertTrue(self.mock.write(req("status", "PAUSED")).ok)

    def test_kill_k0_reads_the_environment_by_default(self) -> None:
        from unittest.mock import patch

        mock = MetaWriteMock(clock=self.clock)
        mock.seed(ADSET, ACT, status="ACTIVE")
        with patch.dict("os.environ", {"PTT_META_AGENT_KILL_K0": "1"}):
            self.assertEqual(mock.write(req("status", "PAUSED")).error, E_KILL_K0)
        with patch.dict("os.environ", {"PTT_META_AGENT_KILL_K0": "0"}):
            self.assertTrue(mock.write(req("status", "PAUSED")).ok)


class TestValidation(Base):
    def test_rejects_bad_values_and_foreign_objects(self) -> None:
        self.assertEqual(self.mock.write(req("status", "DELETED")).error, E_INVALID)
        self.assertEqual(self.mock.write(req("daily_budget", -1)).error, E_INVALID)
        self.assertEqual(self.mock.write(req("daily_budget", True)).error, E_INVALID)
        self.assertEqual(self.mock.write(req("daily_budget", 1.5)).error, E_INVALID)
        self.assertEqual(self.mock.write(req("bid_amount", 5)).error, E_INVALID)
        self.assertEqual(self.mock.write(req("name", 5)).error, E_INVALID)
        self.assertEqual(self.mock.write(req("name", "x", obj="missing")).error, E_NOT_FOUND)
        self.assertEqual(self.mock.write(req("name", "x", obj="adset-b")).error, E_NOT_FOUND)
        self.assertTrue(self.mock.write(req("url_tags", "utm_source=fb")).ok)
        self.assertTrue(self.mock.write(req("status", "PAUSED")).ok)

    def test_no_network(self) -> None:
        with block_outbound_network():
            self.assertTrue(self.mock.write(req("name", "offline")).ok)
        self.assertEqual(len(self.mock.calls), 1)


if __name__ == "__main__":
    unittest.main()
