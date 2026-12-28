"""Content Agent E11 unit tests. No database and no network."""
from __future__ import annotations

import unittest
from pathlib import Path

from ptt_meta.agent_flags import content_flag_enabled
from ptt_meta.content_ca1_auto import (
    CA1_AUTO_FLAG,
    clamp_ca1_thresholds,
    trust_metrics,
    trust_passes,
)
from ptt_meta.content_ca1_auto_api import dispatch_ca1_auto
from ptt_meta.policy_params import CONTENT_POLICY_DEFAULTS, policy_param
from tests.meta_agent_net_guard import block_outbound_network

ROOT = Path(__file__).resolve().parents[1]


class _Who:
    def __init__(self, *, kind="staff", actor="admin-a", tenant="e1100000-0000-4000-8000-00000000000a",
                 client_scope="*"):
        self.kind = kind
        self.actor = actor
        self.tenant = tenant
        self.client = ""
        self.client_scope = client_scope


class _Deps:
    def __init__(self, connect, environ=None):
        self.connect = connect
        self.environ = environ if environ is not None else {}
        self.clock = None


class TestE11FlagsAndPolicy(unittest.TestCase):
    def test_ca1_auto_flag_defaults_off(self) -> None:
        self.assertFalse(content_flag_enabled(CA1_AUTO_FLAG, {}))
        self.assertEqual(CA1_AUTO_FLAG, "PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED")

    def test_qc16_thresholds_stay_null(self) -> None:
        values = {row.key: row.value for row in CONTENT_POLICY_DEFAULTS}
        self.assertIs(values["content_approval.ca1_auto_approve"], False)
        self.assertIsNone(values["content_approval.ca1_trust.min_shadow_posts"])
        self.assertIsNone(values["content_approval.ca1_trust.window_days"])
        self.assertIsNone(values["content_approval.ca1_trust.min_agreement_rate"])
        self.assertIsNone(values["content_approval.ca1_auto_max_reject_rate"])
        self.assertIsNone(values["content_approval.ca1_dedup.max_similarity"])
        self.assertEqual(values["content_approval.ca1_dedup.window_days"], 14)
        self.assertEqual(values["content_approval.ca1_dedup.method"], "text_shingle_jaccard")
        self.assertIsNone(policy_param("content_approval.ca1_trust.min_shadow_posts").value)

    def test_approval_module_still_does_not_name_the_auto_flag(self) -> None:
        text = (ROOT / "ptt_meta" / "content_approval.py").read_text()
        self.assertNotIn("PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED", text)
        self.assertNotIn("ca1_auto_approve", text)

    def test_looser_tenant_thresholds_clamp_to_platform_ceiling(self) -> None:
        platform = {
            "content_approval.ca1_trust.min_shadow_posts": 10,
            "content_approval.ca1_trust.min_agreement_rate": 0.9,
            "content_approval.ca1_auto_max_reject_rate": 0.05,
            "content_approval.ca1_dedup.max_similarity": 0.4,
        }
        tenant = {
            "content_approval.ca1_trust.min_shadow_posts": 2,
            "content_approval.ca1_trust.min_agreement_rate": 0.5,
            "content_approval.ca1_auto_max_reject_rate": 0.4,
            "content_approval.ca1_dedup.max_similarity": 0.9,
        }
        clamped, changed = clamp_ca1_thresholds(platform, tenant)
        self.assertEqual(clamped["content_approval.ca1_trust.min_shadow_posts"], 10)
        self.assertEqual(clamped["content_approval.ca1_trust.min_agreement_rate"], 0.9)
        self.assertEqual(clamped["content_approval.ca1_auto_max_reject_rate"], 0.05)
        self.assertEqual(clamped["content_approval.ca1_dedup.max_similarity"], 0.4)
        self.assertTrue(changed)

    def test_null_platform_ceiling_stays_fail_closed(self) -> None:
        platform = {
            "content_approval.ca1_trust.min_shadow_posts": None,
            "content_approval.ca1_trust.min_agreement_rate": None,
            "content_approval.ca1_auto_max_reject_rate": None,
            "content_approval.ca1_dedup.max_similarity": None,
        }
        tenant = {
            "content_approval.ca1_trust.min_shadow_posts": 1,
            "content_approval.ca1_trust.min_agreement_rate": 0.1,
            "content_approval.ca1_auto_max_reject_rate": 0.9,
            "content_approval.ca1_dedup.max_similarity": 0.99,
        }
        clamped, _changed = clamp_ca1_thresholds(platform, tenant)
        self.assertIsNone(clamped["content_approval.ca1_trust.min_shadow_posts"])
        self.assertIsNone(clamped["content_approval.ca1_dedup.max_similarity"])


class TestE11TrustMath(unittest.TestCase):
    def test_counts_verbatim_and_reject_rates(self) -> None:
        metrics = trust_metrics(["approved_verbatim", "approved_verbatim", "edited", "rejected"])
        self.assertEqual(metrics["shadow_posts"], 4)
        self.assertAlmostEqual(metrics["agreement_rate"], 0.5)
        self.assertAlmostEqual(metrics["reject_rate"], 0.25)

    def test_null_threshold_or_missing_rows_fail(self) -> None:
        metrics = trust_metrics([])
        self.assertFalse(trust_passes(metrics, {
            "min_shadow_posts": None, "min_agreement_rate": 0.8, "max_reject_rate": 0.1, "enabled": True,
        }))
        self.assertFalse(trust_passes(trust_metrics(["approved_verbatim"]), {
            "min_shadow_posts": 3, "min_agreement_rate": 0.8, "max_reject_rate": 0.1, "enabled": True,
        }))
        self.assertFalse(trust_passes(trust_metrics(["approved_verbatim"] * 3), {
            "min_shadow_posts": 3, "min_agreement_rate": 0.8, "max_reject_rate": 0.1, "enabled": False,
        }))
        self.assertTrue(trust_passes(trust_metrics(["approved_verbatim"] * 3), {
            "min_shadow_posts": 3, "min_agreement_rate": 0.8, "max_reject_rate": 0.1, "enabled": True,
        }))


class TestE11ApiGuards(unittest.TestCase):
    def test_flag_off_is_404_before_database(self) -> None:
        def boom():
            raise AssertionError("database opened")

        with block_outbound_network():
            status, body = dispatch_ca1_auto(_Deps(boom, {}), _Who(), "GET", "/content-ca1-auto/me", {}, b"")
        self.assertEqual(status, 404)
        self.assertEqual(body["error"], "content_ca1_auto_disabled")

    def test_client_kind_and_bad_uuid(self) -> None:
        env = {
            "PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED": "1",
            "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED": "1",
        }

        def boom():
            raise AssertionError("database opened")

        status, _body = dispatch_ca1_auto(
            _Deps(boom, env), _Who(kind="client"), "GET", "/content-ca1-auto/me", {}, b"",
        )
        self.assertEqual(status, 404)
        status, body = dispatch_ca1_auto(
            _Deps(boom, env), _Who(), "POST", "/content-ca1-auto/jobs/not-a-uuid/cancel", {}, b"{}",
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "invalid_id")


if __name__ == "__main__":
    unittest.main()
