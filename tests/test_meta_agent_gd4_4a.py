"""GĐ4 4A unit tests: flags default OFF, UTM normalisation, match order, no fbclid matching."""
from __future__ import annotations

import os
import unittest
from pathlib import Path
from unittest.mock import patch

from tests.meta_agent_net_guard import block_outbound_network
from ptt_crm.utm_capture import extract_lead_utm, looks_like_contact, normalize_utm_text
from ptt_meta.agent_flags import (
    CATALOG,
    GD4_CATALOG,
    crm_attribution_enabled,
    crm_value_split_enabled,
    flag_enabled,
    gd4_flag_enabled,
    gd4_flag_names,
)
from ptt_meta.lead_attribution import match_lead
from ptt_meta.purchase_value import parse_purchase_value, parse_purchases

ROOT = Path(__file__).resolve().parents[1]
FLAGS_DOC = ROOT / "docs/meta-agent-flags.md"
ENV_EXAMPLE = ROOT / "services/ptt-crm-api/.env.example"
TS_FLAGS = ROOT / "services/ptt-crm-api/src/meta-agent/meta-agent-flags.ts"

VALUE_SPLIT = "PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED"
ATTRIBUTION = "PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED"


class TestGd4Flags(unittest.TestCase):
    def setUp(self) -> None:
        self._net = block_outbound_network()
        self._net.__enter__()

    def tearDown(self) -> None:
        self._net.__exit__(None, None, None)

    def test_catalog_is_separate_and_default_off(self) -> None:
        names = gd4_flag_names()
        self.assertEqual(
            names,
            (
                VALUE_SPLIT,
                ATTRIBUTION,
                "PTT_META_AGENT_CRM_CPQL_ENABLED",
                "PTT_META_AGENT_CRM_RULE_SCORE_ENABLED",
                "PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED",
                "PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED",
            ),
        )
        catalog_names = {flag.name for flag in CATALOG}
        for flag in GD4_CATALOG:
            self.assertNotIn(flag.name, catalog_names)
            self.assertFalse(gd4_flag_enabled(flag.name, {}))
            self.assertFalse(flag_enabled(flag.name, {flag.name: "1"}))
        self.assertFalse(crm_value_split_enabled({}))
        self.assertFalse(crm_attribution_enabled({}))

    def test_truthy_values_and_docs(self) -> None:
        self.assertTrue(gd4_flag_enabled(VALUE_SPLIT, {VALUE_SPLIT: "1"}))
        self.assertTrue(gd4_flag_enabled(ATTRIBUTION, {ATTRIBUTION: " on "}))
        self.assertFalse(gd4_flag_enabled(VALUE_SPLIT, {VALUE_SPLIT: "0"}))
        doc = FLAGS_DOC.read_text(encoding="utf-8")
        example = ENV_EXAMPLE.read_text(encoding="utf-8")
        ts = TS_FLAGS.read_text(encoding="utf-8")
        for name in (VALUE_SPLIT, ATTRIBUTION):
            self.assertIn(name, doc)
            self.assertIn(f"{name}=0", example)
            self.assertNotIn(f"{name}=1", example)
            self.assertIn(name, ts)
        self.assertIn("điểm CRM ≥ 80", doc)


class TestUtmCapture(unittest.TestCase):
    def setUp(self) -> None:
        self._net = block_outbound_network()
        self._net.__enter__()

    def tearDown(self) -> None:
        self._net.__exit__(None, None, None)

    def test_normalises_and_drops_contact_like_values(self) -> None:
        self.assertEqual(normalize_utm_text("  Meta  ", lower=True), "meta")
        self.assertEqual(normalize_utm_text("Paid%20Social", lower=True), "paid social")
        self.assertIsNone(normalize_utm_text("lead@example.com"))
        self.assertIsNone(normalize_utm_text("0901234567"))
        self.assertTrue(looks_like_contact("lead@example.com"))
        extracted = extract_lead_utm(
            {
                "utm_source": " FaceBook ",
                "utm_medium": "CPC",
                "utm_campaign": "Spring",
                "utm_content": "111222333",
                "utm_term": "444555666",
                "fbclid": "IwAR0abc",
                "landing_url": "https://example.com/p?utm_source=ignored&ad_id=999",
            }
        )
        self.assertEqual(extracted["utm_source"], "facebook")
        self.assertEqual(extracted["utm_medium"], "cpc")
        self.assertEqual(extracted["utm_campaign"], "Spring")
        self.assertEqual(extracted["meta_ad_id"], "111222333")
        self.assertEqual(extracted["meta_adset_id"], "444555666")
        self.assertEqual(extracted["fbclid"], "IwAR0abc")
        self.assertEqual(extracted["meta_campaign_id"], None)

    def test_reads_ids_from_landing_url_when_fields_missing(self) -> None:
        extracted = extract_lead_utm(
            {"landing_url": "https://landing.example/x?utm_campaign=Spring&ad_id=123&adset_id=456&campaign_id=789&fbclid=zz"}
        )
        self.assertEqual(extracted["utm_campaign"], "Spring")
        self.assertEqual(extracted["meta_ad_id"], "123")
        self.assertEqual(extracted["meta_adset_id"], "456")
        self.assertEqual(extracted["meta_campaign_id"], "789")
        self.assertEqual(extracted["fbclid"], "zz")

    def test_reads_short_utm_keys_from_nested_meta(self) -> None:
        extracted = extract_lead_utm(
            {
                "source": "website",
                "meta": {
                    "utm": {
                        "source": "fb",
                        "medium": "cpc",
                        "campaign": "Spring",
                        "content": "321",
                        "term": "654",
                        "fbclid": "short-click",
                        "ad_id": "321",
                        "adset_id": "654",
                        "campaign_id": "987",
                        "leadgen_id": "111",
                    }
                },
            }
        )
        self.assertEqual(extracted["utm_source"], "fb")
        self.assertEqual(extracted["utm_medium"], "cpc")
        self.assertEqual(extracted["utm_campaign"], "Spring")
        self.assertEqual(extracted["utm_content"], "321")
        self.assertEqual(extracted["utm_term"], "654")
        self.assertEqual(extracted["fbclid"], "short-click")
        self.assertEqual(extracted["meta_ad_id"], "321")
        self.assertEqual(extracted["meta_adset_id"], "654")
        self.assertEqual(extracted["meta_campaign_id"], "987")
        self.assertEqual(extracted["meta_leadgen_id"], "111")

    def test_utm_star_keys_win_over_short_keys(self) -> None:
        extracted = extract_lead_utm(
            {
                "utm_source": "META",
                "meta": {"utm": {"source": "fb", "utm_source": "ignored", "campaign": "Short", "utm_campaign": "Long"}},
            }
        )
        self.assertEqual(extracted["utm_source"], "meta")
        self.assertEqual(extracted["utm_campaign"], "Long")

    def test_non_digit_campaign_id_falls_through_to_nested_id(self) -> None:
        extracted = extract_lead_utm(
            {
                "campaign_id": "Spring",
                "utm_campaign": "Spring",
                "landing_url": "https://landing.example/x?campaign_id=33001&ad_id=12001&adset_id=23001",
                "meta": {"utm": {"campaign": "Spring", "campaign_id": "33001"}},
            }
        )
        self.assertEqual(extracted["utm_campaign"], "Spring")
        self.assertEqual(extracted["meta_campaign_id"], "33001")
        self.assertEqual(extracted["meta_ad_id"], "12001")
        self.assertEqual(extracted["meta_adset_id"], "23001")

    def test_python_and_expected_nest_rules_agree_on_fixture(self) -> None:
        extracted = extract_lead_utm(
            {
                "utm_source": "META",
                "utm_medium": "Paid",
                "utm_content": "lead@example.com",
                "utm_term": "adset-3",
                "fbclid": "rawclick",
            }
        )
        self.assertEqual(extracted["utm_source"], "meta")
        self.assertEqual(extracted["utm_medium"], "paid")
        self.assertIsNone(extracted["utm_content"])
        self.assertEqual(extracted["utm_term"], "adset-3")
        self.assertEqual(extracted["fbclid"], "rawclick")
        self.assertIsNone(extracted["meta_adset_id"])


class TestLeadMatch(unittest.TestCase):
    def setUp(self) -> None:
        self._net = block_outbound_network()
        self._net.__enter__()

    def tearDown(self) -> None:
        self._net.__exit__(None, None, None)

    ads = {"11": {"campaign_id": "33", "adset_id": "22", "ad_id": "11"}}
    adsets = {"22": {"campaign_id": "33", "adset_id": "22"}}
    campaigns = {"33": "33"}
    names = {"spring": ["33"], "dup": ["33", "44"]}

    def test_lead_ads_id_wins(self) -> None:
        out = match_lead(
            extracted={"meta_leadgen_id": "99", "meta_ad_id": "11", "utm_campaign": "spring", "fbclid": "x"},
            lead_source="lead_ads",
            ads=self.ads,
            adsets=self.adsets,
            campaigns=self.campaigns,
            campaign_names=self.names,
        )
        self.assertEqual(out["match_method"], "lead_ads_id")
        self.assertEqual(out["match_level"], "ad")
        self.assertEqual(out["confidence"], 1.0)
        self.assertEqual(out["adset_id"], "22")

    def test_lead_ads_ad_outside_client_is_unmatched(self) -> None:
        out = match_lead(
            extracted={"meta_leadgen_id": "99", "meta_ad_id": "999"},
            lead_source="lead_ads",
            ads=self.ads,
            adsets=self.adsets,
            campaigns=self.campaigns,
            campaign_names=self.names,
        )
        self.assertEqual(out["match_method"], "unmatched")
        self.assertEqual(out["unmatched_reason"], "ad_not_in_client")
        self.assertIsNone(out["match_level"])

    def test_leadgen_without_ad_id_is_unmatched(self) -> None:
        out = match_lead(
            extracted={"meta_leadgen_id": "99", "utm_content": "11"},
            lead_source="lead_ads",
            ads=self.ads,
            adsets=self.adsets,
            campaigns=self.campaigns,
            campaign_names=self.names,
        )
        self.assertEqual(out["unmatched_reason"], "lead_ads_missing_ad_id")

    def test_utm_id_then_name(self) -> None:
        ad = match_lead(
            extracted={"meta_ad_id": "11"},
            lead_source="website",
            ads=self.ads,
            adsets=self.adsets,
            campaigns=self.campaigns,
            campaign_names=self.names,
        )
        self.assertEqual((ad["match_method"], ad["match_level"], ad["confidence"]), ("utm_id", "ad", 0.9))
        adset = match_lead(
            extracted={"meta_adset_id": "22"},
            lead_source="website",
            ads=self.ads,
            adsets=self.adsets,
            campaigns=self.campaigns,
            campaign_names=self.names,
        )
        self.assertEqual((adset["match_method"], adset["match_level"], adset["confidence"]), ("utm_id", "adset", 0.8))
        camp = match_lead(
            extracted={"meta_campaign_id": "33"},
            lead_source="website",
            ads=self.ads,
            adsets=self.adsets,
            campaigns=self.campaigns,
            campaign_names=self.names,
        )
        self.assertEqual((camp["match_method"], camp["match_level"], camp["confidence"]), ("utm_id", "campaign", 0.7))
        named = match_lead(
            extracted={"utm_campaign": "Spring"},
            lead_source="website",
            ads=self.ads,
            adsets=self.adsets,
            campaigns=self.campaigns,
            campaign_names=self.names,
        )
        self.assertEqual((named["match_method"], named["confidence"]), ("utm_name", 0.5))

    def test_ambiguous_name_and_fbclid_unused(self) -> None:
        amb = match_lead(
            extracted={"utm_campaign": "dup", "fbclid": "click-1"},
            lead_source="website",
            ads=self.ads,
            adsets=self.adsets,
            campaigns=self.campaigns,
            campaign_names=self.names,
        )
        self.assertEqual(amb["unmatched_reason"], "ambiguous_name")
        none = match_lead(
            extracted={"fbclid": "click-1"},
            lead_source="website",
            ads=self.ads,
            adsets=self.adsets,
            campaigns=self.campaigns,
            campaign_names=self.names,
        )
        self.assertEqual(none["unmatched_reason"], "no_signal")
        missing = match_lead(
            extracted={"meta_ad_id": "77"},
            lead_source="website",
            ads=self.ads,
            adsets=self.adsets,
            campaigns=self.campaigns,
            campaign_names=self.names,
        )
        self.assertEqual(missing["unmatched_reason"], "no_match")


class TestPurchaseValue(unittest.TestCase):
    def setUp(self) -> None:
        self._net = block_outbound_network()
        self._net.__enter__()

    def tearDown(self) -> None:
        self._net.__exit__(None, None, None)

    def test_same_purchase_types_as_nest(self) -> None:
        actions = [
            {"action_type": "purchase", "value": "2"},
            {"action_type": "lead", "value": "9"},
            {"action_type": "omni_purchase", "value": "1"},
        ]
        values = [
            {"action_type": "purchase", "value": "10.5"},
            {"action_type": "offsite_conversion.fb_pixel_purchase", "value": "1.5"},
        ]
        self.assertEqual(parse_purchases(actions), 3)
        self.assertEqual(parse_purchase_value(values), 12.0)


class TestFlagOffKeepsInsightFields(unittest.TestCase):
    def setUp(self) -> None:
        self._net = block_outbound_network()
        self._net.__enter__()

    def tearDown(self) -> None:
        self._net.__exit__(None, None, None)

    def test_fields_omit_action_values_when_split_off(self) -> None:
        from ptt_meta.graph_insights import _insight_fields

        with patch.dict(os.environ, {VALUE_SPLIT: "0"}, clear=False):
            self.assertNotIn("action_values", _insight_fields("campaign"))
        with patch.dict(os.environ, {VALUE_SPLIT: "1"}, clear=False):
            self.assertIn("action_values", _insight_fields("campaign"))

    def test_split_on_hides_leftover_platform_roas(self) -> None:
        from ptt_meta.roas import apply_crm_value_split_display

        with patch.dict(os.environ, {VALUE_SPLIT: "1"}, clear=False):
            out = apply_crm_value_split_display(
                {
                    "summary": {"total_spend": 100, "total_conversion_value": 50, "avg_roas": 0.5, "roas_stub": False},
                    "series": [{"conversion_value": 50, "conversion_value_platform": 50, "roas": 0.5}],
                },
                platform_conversion_value=50,
            )
        self.assertIsNone(out["summary"]["avg_roas"])
        self.assertEqual(out["summary"]["crm_revenue_message"], "chưa có dữ liệu doanh thu CRM")
        self.assertEqual(out["platform"]["roas_label"], "ROAS nền tảng (Meta báo)")

    def test_budget_recommend_treats_leftover_platform_as_missing_crm(self) -> None:
        from ptt_meta.budget_recommend import _recommendations

        row = ["c", "code", "name", "camp", "Spring", 100, 10, 50, 200, 1, 50]
        with patch.dict(os.environ, {VALUE_SPLIT: "1"}, clear=False):
            recs = _recommendations([row], 15, 10, 1.15, 0.85)
        self.assertEqual(recs[0]["recommendation_type"], "increase_budget")


class TestAttributionJobK0(unittest.TestCase):
    def setUp(self) -> None:
        self._net = block_outbound_network()
        self._net.__enter__()

    def tearDown(self) -> None:
        self._net.__exit__(None, None, None)

    def test_k0_blocks_job_and_writes_nothing(self) -> None:
        from ptt_jobs.handlers import meta_lead_attribution as job_mod

        with patch.dict(os.environ, {ATTRIBUTION: "1", "PTT_META_AGENT_KILL_K0": "1"}, clear=False):
            with patch.object(job_mod, "mark_job_done") as done, patch.object(
                job_mod, "run_lead_attribution"
            ) as run:
                out = job_mod.run_meta_lead_attribution_job({"id": "job-k0", "payload": {"tenant_id": "t"}})
        self.assertTrue(out.get("blocked"))
        self.assertEqual(out.get("reason"), "k0_engaged")
        run.assert_not_called()
        done.assert_called_once_with("job-k0")


if __name__ == "__main__":
    unittest.main()
