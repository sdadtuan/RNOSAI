"""C0: GĐ2 flags stay off, policy nulls stay null, the fake LLM does not dial out."""
from __future__ import annotations

import unittest

from ptt_meta.agent_flags import CATALOG, flag_enabled
from ptt_meta.policy_params import (
    PLATFORM_AUTO_CAP_PCT,
    STATUS_UNSET,
    exceeds_platform_auto_cap,
    load_policy_defaults,
    policy_param,
)
from tests.meta_agent_fake_llm import FakeLlmClient, FakeLlmResponse
from tests.meta_agent_net_guard import block_outbound_network


class TestGd2C0(unittest.TestCase):
    def test_gd1_flags_remain_and_gd2_flags_default_off(self) -> None:
        batches = {flag.batch[0] for flag in CATALOG}
        self.assertEqual(batches, {"B", "C", "D"})
        gd1 = [flag for flag in CATALOG if flag.batch.startswith("B")]
        gd2 = [flag for flag in CATALOG if flag.batch.startswith("C")]
        self.assertEqual(len(gd1), 20)
        self.assertEqual(len(gd2), 17)
        for flag in gd2:
            self.assertFalse(flag_enabled(flag.name, {}))
            self.assertFalse(flag_enabled(flag.name, {flag.name: "0"}))

    def test_unset_policy_params_stay_null(self) -> None:
        rows = load_policy_defaults()
        keys = [row.key for row in rows]
        self.assertEqual(len(keys), len(set(keys)))
        unset = [row for row in rows if row.status == STATUS_UNSET]
        self.assertGreaterEqual(len(unset), 1)
        for row in unset:
            self.assertIsNone(row.value, row.key)
        self.assertIsNone(policy_param("shadow.min_agreement_rate").value)
        self.assertEqual(policy_param("llm.tenant_daily_cap_usd").value, "3")
        self.assertEqual(policy_param("agents.model_routing.light").value, "claude-haiku-5-5")
        self.assertIsNone(policy_param("agents.model_routing.fallback_provider").value)
        self.assertIsNone(policy_param("llm.image_provider").value)
        self.assertIsNone(policy_param("llm.video_provider").value)
        self.assertIsNone(policy_param("pause.cpl_multiple_m").value)
        self.assertEqual(policy_param("learning.budget_change_significant_pct").value, 20)
        self.assertEqual(policy_param("consecutive_breach.checks").value, 2)
        self.assertEqual(PLATFORM_AUTO_CAP_PCT, 10)
        self.assertFalse(exceeds_platform_auto_cap(10))
        self.assertTrue(exceeds_platform_auto_cap(10.01))
        self.assertTrue(exceeds_platform_auto_cap(12))

    def test_fake_llm_returns_the_recorded_text_without_a_socket(self) -> None:
        client = FakeLlmClient(FakeLlmResponse(text="mau cau", parsed={"ok": True}))
        with block_outbound_network():
            out = client.complete("Khach Test A")
        self.assertEqual(out.text, "mau cau")
        self.assertEqual(out.parsed, {"ok": True})
        self.assertEqual(client.prompts, ["Khach Test A"])


if __name__ == "__main__":
    unittest.main()
