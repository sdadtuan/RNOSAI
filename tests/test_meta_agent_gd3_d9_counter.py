"""GĐ3 D9 C1: 500 Marketing API calls / 15 days counter (FR-9.11, FR-1.4). No database, no Meta call."""
from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone
from typing import Any

from ptt_meta.full_access_counter import (
    COUNT_SQL,
    FULL_ACCESS_CALLS,
    FULL_ACCESS_WINDOW_DAYS,
    TENANT_RLS_SQL,
    full_access_progress,
    progress_from_calls,
)

NOW = datetime(2026, 12, 20, 12, 0, tzinfo=timezone.utc)
A = "00000000-0000-4000-8000-0000000c0a01"
B = "00000000-0000-4000-8000-0000000c0b02"


def calls(tenant: str, n: int, *, account: str = "act_1", age: timedelta = timedelta(hours=1)) -> list:
    return [(tenant, account, NOW - age - timedelta(seconds=i)) for i in range(n)]


class TestRule(unittest.TestCase):
    def test_spec_constants(self) -> None:
        self.assertEqual((FULL_ACCESS_CALLS, FULL_ACCESS_WINDOW_DAYS), (500, 15))

    def test_499_is_not_enough_500_is(self) -> None:
        short = progress_from_calls(A, calls(A, 499), now=NOW)
        self.assertEqual((short.count, short.missing, short.eligible), (499, 1, False))
        enough = progress_from_calls(A, calls(A, 500), now=NOW)
        self.assertEqual((enough.count, enough.missing, enough.eligible), (500, 0, True))
        self.assertEqual(enough.threshold, 500)

    def test_old_calls_and_other_tenants_do_not_count(self) -> None:
        rows = (calls(A, 499) + calls(A, 30, age=timedelta(days=15)) + calls(A, 5, age=timedelta(days=20))
                + calls(B, 600))
        found = progress_from_calls(A, rows, now=NOW)
        self.assertEqual((found.count, found.eligible), (499, False))
        self.assertEqual(progress_from_calls(B, rows, now=NOW).count, 600)
        just_inside = progress_from_calls(A, [(A, "act_1", NOW - timedelta(days=15) + timedelta(seconds=1))], now=NOW)
        self.assertEqual(just_inside.count, 1)
        future = progress_from_calls(A, [(A, "act_1", NOW + timedelta(seconds=1))], now=NOW)
        self.assertEqual(future.count, 0)

    def test_window_and_earliest_leave(self) -> None:
        oldest = NOW - timedelta(days=10)
        found = progress_from_calls(A, [(A, "act_1", oldest), (A, "act_1", NOW - timedelta(days=1))], now=NOW)
        self.assertEqual(found.window_start, NOW - timedelta(days=15))
        self.assertEqual(found.window_end, NOW)
        self.assertEqual(found.earliest_leaves_at, oldest + timedelta(days=15))
        self.assertIsNone(progress_from_calls(A, [], now=NOW).earliest_leaves_at)

    def test_per_ad_account(self) -> None:
        rows = calls(A, 300, account="act_1") + calls(A, 250, account="act_2")
        self.assertEqual(progress_from_calls(A, rows, now=NOW).count, 550)
        one = progress_from_calls(A, rows, now=NOW, ad_account_id="act_2")
        self.assertEqual((one.count, one.ad_account_id, one.eligible), (250, "act_2", False))

    def test_naive_now_is_utc(self) -> None:
        found = progress_from_calls(A, calls(A, 1), now=NOW.replace(tzinfo=None))
        self.assertEqual(found.window_end, NOW)


class FakeCursor:
    def __init__(self, conn: "FakeConn") -> None:
        self.conn = conn

    def __enter__(self) -> "FakeCursor":
        return self

    def __exit__(self, *exc: Any) -> None:
        return None

    def execute(self, sql: str, params: dict) -> None:
        self.conn.executed.append((sql, dict(params)))

    def fetchall(self) -> list:
        return self.conn.rows


class FakeConn:
    def __init__(self, rows: list) -> None:
        self.rows, self.executed, self.commits = rows, [], 0

    def cursor(self) -> FakeCursor:
        return FakeCursor(self)

    def commit(self) -> None:
        self.commits += 1


class TestDatabaseShape(unittest.TestCase):
    def test_sets_tenant_rls_and_filters_by_tenant(self) -> None:
        conn = FakeConn([("act_1", 320, NOW - timedelta(days=3)), ("act_2", 200, NOW - timedelta(days=9))])
        total = full_access_progress(conn, A, now=NOW)
        self.assertEqual((total.count, total.eligible), (520, True))
        self.assertEqual(total.earliest_leaves_at, NOW - timedelta(days=9) + timedelta(days=15))
        (rls, rls_params), (count, params) = conn.executed
        self.assertEqual(rls, TENANT_RLS_SQL)
        self.assertIn("'app.meta_tenant_rls', 'on', true", rls)
        self.assertEqual(rls_params, {"tenant_id": A})
        self.assertEqual(count, COUNT_SQL)
        self.assertIn("tenant_id = %(tenant_id)s::uuid", count)
        self.assertEqual(params, {"tenant_id": A, "start": NOW - timedelta(days=15), "now": NOW,
                                  "ad_account_id": None})
        self.assertEqual(conn.commits, 1)
        self.assertNotIn("INSERT", count.upper())
        self.assertNotIn("UPDATE", count.upper())

    def test_by_ad_account_sorted(self) -> None:
        conn = FakeConn([("act_2", 200, NOW - timedelta(days=9)), ("act_1", 520, NOW - timedelta(days=3))])
        found = full_access_progress(conn, A, now=NOW, by_ad_account=True)
        self.assertEqual([(p.ad_account_id, p.count, p.eligible) for p in found],
                         [("act_1", 520, True), ("act_2", 200, False)])

    def test_tenant_required(self) -> None:
        with self.assertRaises(ValueError):
            full_access_progress(FakeConn([]), "", now=NOW)


if __name__ == "__main__":
    unittest.main()
