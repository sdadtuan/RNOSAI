"""Content Agent E2 without a database: flag default OFF, channel rule, weight conversion, input checks, and the
calendar proposal (deterministic, never approved, pillar shares, seasonality labels)."""
from __future__ import annotations

import os
import unittest
from datetime import date
from decimal import Decimal
from unittest import mock

from ptt_meta import content_planning as cp

PILLARS = [
    {"id": "p-a", "name": "A", "objective": "awareness", "target_share": Decimal("0.5")},
    {"id": "p-b", "name": "B", "objective": "lead", "target_share": Decimal("0.3")},
    {"id": "p-c", "name": "C", "objective": "sales", "target_share": Decimal("0.2")},
]
BASE = dict(date_from=date(2027, 3, 1), date_to=date(2027, 3, 14), timezone_name="Asia/Ho_Chi_Minh",
            channels=["facebook_page"], posts_per_week={"facebook_page": 3}, post_times=["09:00"],
            weekdays=[1, 2, 3, 4, 5], pillars=PILLARS)


class TestFlag(unittest.TestCase):
    def test_default_off_and_every_call_refuses_without_opening_a_connection(self) -> None:
        def no_connect():
            raise AssertionError("a connection was opened with the flag off")

        planning = cp.ContentPlanning(no_connect)
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(cp.PLANNING_FLAG, None)
            self.assertFalse(cp.planning_enabled())
            calls = [
                lambda: planning.list_pillars("t", "c"),
                lambda: planning.create_pillar("t", "c", {}, actor="u"),
                lambda: planning.list_calendar("t", "c"),
                lambda: planning.propose_calendar("t", "c", {}, actor="u"),
                lambda: planning.approve_calendar("t", "c", ["x"], approver="u"),
                lambda: planning.list_templates("t", "c"),
                lambda: planning.list_campaigns("t", "c"),
            ]
            for call in calls:
                with self.assertRaises(cp.PlanningDisabled):
                    call()

    def test_only_truthy_values_turn_it_on(self) -> None:
        for raw, want in (("1", True), ("true", True), ("on", True), ("0", False), ("", False), ("yes ", True)):
            self.assertEqual(cp.planning_enabled({cp.PLANNING_FLAG: raw}), want, raw)


class TestChannelsAndWeights(unittest.TestCase):
    def test_only_facebook_page_and_instagram(self) -> None:
        self.assertEqual(cp.channel_to_db("facebook_page"), "fb_page")
        self.assertEqual(cp.channel_to_db("instagram"), "ig")
        for bad in ("facebook_group", "group", "threads", "tiktok", "youtube", "fb_page", "ig", "", None, "FACEBOOK"):
            with self.assertRaises(cp.PlanningError) as caught:
                cp.channel_to_db(bad)
            self.assertEqual(caught.exception.code, "channel_not_supported")

    def test_weight_pct_maps_to_target_share(self) -> None:
        self.assertEqual(cp.weight_to_share(40), Decimal("0.4000"))
        self.assertEqual(cp.weight_to_share("12.5"), Decimal("0.1250"))
        self.assertEqual(cp.weight_to_share(0), Decimal("0.0000"))
        self.assertEqual(cp.share_to_weight(Decimal("0.1250")), 12.5)
        for bad in (-1, 100.01, 101, "abc", True, None, 12.345, float("nan")):
            with self.assertRaises(cp.PlanningError):
                cp.weight_to_share(bad)

    def test_every_two_decimal_weight_from_0_to_100_is_accepted(self) -> None:
        for hundredths in range(0, 10001):
            pct = Decimal(hundredths) / Decimal(100)
            self.assertEqual(cp.weight_to_share(pct), (pct / Decimal(100)).quantize(Decimal("0.0001")), str(pct))
            self.assertEqual(cp.weight_to_share(float(pct)), (pct / Decimal(100)).quantize(Decimal("0.0001")), str(pct))


class TestCalendarDates(unittest.TestCase):
    def test_impossible_dates_are_refused_and_leap_day_2028_is_kept(self) -> None:
        for bad in ("2027-02-30", "2027-04-31", "2027-02-29"):
            with self.assertRaises(cp.PlanningError) as caught:
                cp._day("date_from", bad)
            self.assertEqual(caught.exception.code, "invalid_date")
            with self.assertRaises(cp.PlanningError) as caught:
                cp._instant("planned_at", f"{bad}T09:00:00+07:00")
            self.assertEqual(caught.exception.code, "invalid_datetime")
        self.assertEqual(cp._day("date_from", "2028-02-29").isoformat(), "2028-02-29")
        self.assertEqual(cp._instant("planned_at", "2028-02-29T09:00:00+07:00").isoformat(), "2028-02-29T02:00:00+00:00")


class TestProposal(unittest.TestCase):
    def test_counts_follow_the_frequency_parameter_and_every_slot_is_proposed(self) -> None:
        for per_week in (1, 3, 5, 7):
            slots = cp.build_proposal(**{**BASE, "posts_per_week": {"facebook_page": per_week}})
            self.assertEqual(len(slots), 2 * per_week)
            self.assertTrue(all(s["status"] == "proposed" for s in slots))
            self.assertTrue(all("approved_by" not in s for s in slots))
        two = cp.build_proposal(**{**BASE, "channels": ["facebook_page", "instagram"],
                                   "posts_per_week": {"facebook_page": 2, "instagram": 4}})
        self.assertEqual(sum(s["channel"] == "facebook_page" for s in two), 4)
        self.assertEqual(sum(s["channel"] == "instagram" for s in two), 8)

    def test_local_time_is_kept_in_the_client_timezone_and_stored_as_utc(self) -> None:
        slots = cp.build_proposal(**BASE)
        first = slots[0]
        self.assertEqual(first["planned_local"], "2027-03-01T09:00:00+07:00")
        self.assertEqual(first["planned_at"].isoformat(), "2027-03-01T02:00:00+00:00")
        self.assertTrue(all(date.fromisoformat(s["planned_local"][:10]).isoweekday() <= 5 for s in slots))

    def test_pillar_counts_follow_the_weights(self) -> None:
        slots = cp.build_proposal(**{**BASE, "posts_per_week": {"facebook_page": 5}})
        counts = {name: sum(s["pillar_name"] == name for s in slots) for name in "ABC"}
        self.assertEqual(counts, {"A": 5, "B": 3, "C": 2})
        self.assertEqual(slots[0]["objective"], "awareness")

    def test_pillars_without_weights_share_what_is_left(self) -> None:
        pillars = [PILLARS[0], {"id": "p-x", "name": "X", "objective": "lead", "target_share": None},
                   {"id": "p-y", "name": "Y", "objective": "lead", "target_share": None}]
        slots = cp.build_proposal(**{**BASE, "posts_per_week": {"facebook_page": 4}, "pillars": pillars})
        counts = {name: sum(s["pillar_name"] == name for s in slots) for name in "AXY"}
        self.assertEqual(counts, {"A": 4, "X": 2, "Y": 2})

    def test_seasonality_labels_mark_the_slots_of_those_days(self) -> None:
        season = [{"date_from": date(2027, 3, 8), "date_to": date(2027, 3, 9), "label": "FAKE mùa vụ"}]
        slots = cp.build_proposal(**{**BASE, "seasonality": season})
        marked = [s for s in slots if s["seasonality"]]
        self.assertTrue(marked)
        self.assertTrue(all(s["planned_local"][:10] in ("2027-03-08", "2027-03-09") for s in marked))
        self.assertTrue(all(s["seasonality"] == ["FAKE mùa vụ"] for s in marked))

    def test_same_input_same_slots(self) -> None:
        self.assertEqual(cp.build_proposal(**BASE), cp.build_proposal(**BASE))

    def test_bad_parameters_are_refused(self) -> None:
        cases = [
            {**BASE, "channels": ["tiktok"], "posts_per_week": {"tiktok": 1}},
            {**BASE, "channels": []},
            {**BASE, "posts_per_week": {}},
            {**BASE, "posts_per_week": {"facebook_page": -1}},
            {**BASE, "posts_per_week": {"facebook_page": 22}},
            {**BASE, "post_times": []},
            {**BASE, "post_times": ["25:00"]},
            {**BASE, "weekdays": []},
            {**BASE, "weekdays": [8]},
            {**BASE, "date_to": date(2027, 2, 1)},
            {**BASE, "date_to": date(2027, 12, 31)},
            {**BASE, "timezone_name": "Mars/Base"},
        ]
        for params in cases:
            with self.assertRaises(cp.PlanningError):
                cp.build_proposal(**params)


if __name__ == "__main__":
    unittest.main()
