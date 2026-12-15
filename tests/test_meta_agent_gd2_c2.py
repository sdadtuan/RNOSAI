"""PB-02 and PB-03 fixtures. Null parameters do not invent a branch."""
from __future__ import annotations

import unittest

from ptt_meta.policy_params import policy_param
from ptt_meta.rec_fatigue import propose_fatigue_pauses, score_ad
from ptt_meta.rec_pause import pinned_object_ids, propose_pauses


def _adset(**kwargs):
    base = {
        "id": "adset-1",
        "campaign_id": "camp-1",
        "status": "active",
        "spend": 300,
        "target_cpl": 100,
        "results": 0,
        "hours_since_start": 30,
        "cpl": 50,
    }
    base.update(kwargs)
    return base


class TestPause(unittest.TestCase):
    def test_positive_when_spend_has_no_result_and_another_adset_remains(self) -> None:
        rows = propose_pauses(
            [_adset(), _adset(id="adset-2", spend=10, results=4, hours_since_start=48)],
            tenant_id="00000000-0000-4000-8000-00000000000a",
        )
        self.assertEqual([row["object_id"] for row in rows], ["adset-1"])
        self.assertIn("spend_without_result", rows[0]["reasons"])
        self.assertNotIn("cpl_multiple", rows[0]["reasons"])

    def test_skips_the_last_active_adset_and_pins(self) -> None:
        alone = propose_pauses([_adset()], tenant_id="t")
        self.assertEqual(alone, [])
        pinned = propose_pauses(
            [_adset(), _adset(id="adset-2", results=3)],
            tenant_id="t",
            pins={"adset-1"},
        )
        self.assertEqual(pinned, [])
        self.assertEqual(pinned_object_ids("t"), set())

    def test_null_cpl_multiple_does_not_fire(self) -> None:
        self.assertIsNone(policy_param("pause.cpl_multiple_m").value)
        rows = propose_pauses(
            [
                _adset(id="adset-1", spend=10, results=5, cpl=900, hours_since_start=48),
                _adset(id="adset-2", spend=10, results=5, cpl=10, hours_since_start=48),
            ],
            tenant_id="t",
        )
        self.assertEqual(rows, [])


class TestFatigue(unittest.TestCase):
    def test_score_uses_only_signals_that_have_thresholds(self) -> None:
        self.assertIsNone(policy_param("PB-03.weights").value)
        self.assertIsNone(policy_param("PB-03.frequency_7d_warm").value)
        tired = score_ad({"impressions": 6000, "audience": "cold", "frequency_7d": 4.2, "ctr_drop_pct": 40})
        self.assertEqual(tired["score"], 100)
        self.assertTrue(tired["recommend"])
        self.assertIn("trọng số chưa cấu hình", tired["notes"][0])
        fresh = score_ad({"impressions": 6000, "audience": "cold", "frequency_7d": 1.2, "ctr_drop_pct": 5})
        self.assertEqual(fresh["score"], 0)
        self.assertFalse(fresh["recommend"])
        small = score_ad({"impressions": 100, "audience": "cold", "frequency_7d": 9, "ctr_drop_pct": 80})
        self.assertFalse(small["eligible"])
        warm = score_ad({"impressions": 6000, "audience": "warm", "frequency_7d": 9, "ctr_drop_pct": 40})
        self.assertNotIn("frequency_7d_warm", warm["signals"])

    def test_pause_needs_another_good_ad(self) -> None:
        tired = {"id": "ad-1", "adset_id": "set-1", "impressions": 8000, "audience": "cold", "frequency_7d": 5, "ctr_drop_pct": 30}
        good = {"id": "ad-2", "adset_id": "set-1", "impressions": 8000, "audience": "cold", "frequency_7d": 1, "ctr_drop_pct": 1, "backup_creative_id": None}
        rows = propose_fatigue_pauses([tired, good])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["creative_task"], "tạo việc cho đội creative")
        only = propose_fatigue_pauses([tired])
        self.assertEqual(only, [])
        backed = propose_fatigue_pauses([{**tired, "backup_creative_id": "cr-9"}, good])
        self.assertEqual(backed[0]["backup_creative_id"], "cr-9")
        self.assertIsNone(backed[0]["creative_task"])


if __name__ == "__main__":
    unittest.main()
