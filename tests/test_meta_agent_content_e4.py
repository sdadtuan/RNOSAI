"""E4 without a database: placement, fingerprints, flags, and the schedule gate when compliance is off."""
from __future__ import annotations

import os
import unittest
from unittest import mock

from ptt_meta.content_compliance import (
    FLAG,
    RULESET,
    ComplianceDisabled,
    ContentCompliance,
    _urls,
    compliance_enabled,
    content_compliance_gate,
    content_fingerprint,
    infer_placement,
)
from ptt_meta.policy_params import CONTENT_POLICY_DEFAULTS, POLICY_DEFAULTS, load_all_policy_defaults, policy_param
from ptt_meta.preflight import TrustedConfig, _industry, run_preflight


class TestPlacementAndFingerprint(unittest.TestCase):
    def test_placement_is_inferred_from_channel_and_format(self) -> None:
        self.assertEqual(infer_placement("fb_page", "story"), "story")
        self.assertEqual(infer_placement("ig", "story"), "story")
        self.assertEqual(infer_placement("fb_page", "reel"), "fb_reels")
        self.assertEqual(infer_placement("ig", "reel"), "ig_reels")
        self.assertEqual(infer_placement("fb_page", "photo"), "fb_feed")
        self.assertEqual(infer_placement("ig", "post"), "ig_feed")
        self.assertEqual(infer_placement("fb_page", "carousel"), "carousel")

    def test_fingerprint_changes_when_caption_or_asset_changes(self) -> None:
        item = {"caption": "A", "script": "", "hashtags": [], "cta": ""}
        assets = [{"id": "1", "aspect_ratio": "1:1", "mime": "image/jpeg", "bytes": 10, "origin": "real",
                   "params": {}, "talent_release": None}]
        first = content_fingerprint(item, assets)
        self.assertEqual(first, content_fingerprint(dict(item), list(assets)))
        changed = dict(item, caption="B")
        self.assertNotEqual(first, content_fingerprint(changed, assets))
        other = [dict(assets[0], aspect_ratio="9:16")]
        self.assertNotEqual(first, content_fingerprint(item, other))
        self.assertEqual(RULESET, "content-e4.1")
        self.assertNotEqual(first, content_fingerprint(dict(item, claims_used=[{"kb_claim_id": "c1"}]), assets))

    def test_http_and_hashtag_urls_are_found_and_trailing_punctuation_is_dropped(self) -> None:
        self.assertEqual(_urls({"caption": "Xem http://example.invalid/a.", "cta": "", "script": "", "hashtags": []}),
                         ["http://example.invalid/a"])
        self.assertEqual(_urls({"caption": "", "cta": "", "script": "", "hashtags": ["https://example.invalid/b"]}),
                         ["https://example.invalid/b"])


class TestFlagsAndPolicy(unittest.TestCase):
    def test_compliance_defaults_off_and_does_not_need_the_llm_flag(self) -> None:
        self.assertFalse(compliance_enabled({}))
        self.assertTrue(compliance_enabled({FLAG: "1"}))
        self.assertFalse(compliance_enabled({FLAG: "0", "PTT_META_AGENT_LLM_ENABLED": "1"}))

    def test_flag_off_raises_before_connect(self) -> None:
        def boom() -> None:
            raise AssertionError("connected")

        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(FLAG, None)
            with self.assertRaises(ComplianceDisabled):
                ContentCompliance(boom).check_item("t", "c", "i")

    def test_gate_refuses_when_the_flag_is_off_without_touching_the_database(self) -> None:
        class Boom:
            def cursor(self) -> None:
                raise AssertionError("queried")

        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop(FLAG, None)
            decision = content_compliance_gate(Boom(), tenant_id="t", client_id="c", item_id="i")
        self.assertEqual(decision, {"allowed": False, "reason": "content_compliance_disabled"})

    def test_content_policy_defaults_stay_out_of_the_gd2_catalogue(self) -> None:
        self.assertEqual(len(POLICY_DEFAULTS), 132)
        self.assertEqual(len(load_all_policy_defaults()), 132 + len(__import__(
            "ptt_meta.policy_params", fromlist=["GD3_POLICY_DEFAULTS"]).GD3_POLICY_DEFAULTS))
        keys = {row.key for row in CONTENT_POLICY_DEFAULTS}
        self.assertEqual(policy_param("ai_disclosure.real_estate_ai_label_text").value, "ảnh minh họa")
        self.assertEqual(policy_param("ai_disclosure.real_estate_ai_label_position").value, "bottom_left")
        self.assertEqual(policy_param("ai_disclosure.real_estate_ai_label_size").value, "readable")
        self.assertIs(policy_param("ai_disclosure.auto_flag").value, True)
        self.assertEqual(policy_param("ai_disclosure.real_estate_ai_min_level").value, "CA2")
        self.assertIsNone(policy_param("ai_disclosure.account_label_warn_share").value)
        self.assertIsNone(policy_param("content_compliance.restricted_industries").value)
        self.assertTrue(keys.isdisjoint({row.key for row in POLICY_DEFAULTS}))

    def test_ads_preflight_still_reports_not_run_when_its_flag_is_off(self) -> None:
        with mock.patch.dict(os.environ, {"PTT_META_AGENT_PREFLIGHT_ENABLED": "0"}, clear=False):
            result = run_preflight({"text": "xin chào"})
        self.assertIs(result["ran"], False)

    def test_ads_industry_rule_still_warns_when_restricted_list_is_unset(self) -> None:
        source = TrustedConfig(loaded=True, industry="dịch vụ", restricted_industries=None)
        checked = _industry({}, source)
        self.assertEqual(checked["verdict"], "WARN")


class TestApiFlagOff(unittest.TestCase):
    def test_dispatch_answers_404_before_database(self) -> None:
        from ptt_meta.content_compliance_api import dispatch_compliance

        class Deps:
            environ = {}
            connect = None

        class Who:
            kind = "staff"
            tenant = "e4000000-0000-4000-8000-00000000000a"
            client_scope = "*"

        status, body = dispatch_compliance(
            Deps(), Who(), "POST",
            "/content-compliance/items/e4000000-0000-4000-8000-0000000000aa/check",
            {}, b'{"client_id":"e4000000-0000-4000-8000-0000000000ca"}',
        )
        self.assertEqual((status, body), (404, {"error": "content_compliance_disabled"}))


if __name__ == "__main__":
    unittest.main()
