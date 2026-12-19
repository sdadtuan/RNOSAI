"""D0: the 16 GĐ3 flags exist everywhere, default OFF, and only their own variable turns them on."""
from __future__ import annotations

import os
import re
import unittest
from pathlib import Path
from unittest.mock import patch

from ptt_meta.agent_flags import (
    CATALOG,
    GD3_UI_FLAGS,
    KILL_K0,
    flag_enabled,
    gd3_flag_names,
    kill_k0_engaged,
)

ROOT = Path(__file__).resolve().parents[1]
GD3 = (
    "PTT_META_AGENT_CR_CORE_ENABLED",
    "PTT_META_AGENT_KILL_SWITCH_ENABLED",
    "PTT_META_AGENT_BREAKERS_ENABLED",
    "PTT_META_AGENT_WRITE_GATEWAY_ENABLED",
    "PTT_META_AGENT_POLICY_LIVE_ENABLED",
    "PTT_META_AGENT_CR_APPROVAL_ENABLED",
    "PTT_META_AGENT_EXECUTOR_ENABLED",
    "PTT_META_AGENT_ROLLBACK_ENABLED",
    "PTT_META_AGENT_TOKEN_ROTATION_ENABLED",
    "PTT_META_AGENT_L2_AUTO_ENABLED",
    "PTT_META_AGENT_L3_PLAYBOOKS_ENABLED",
    "PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED",
    "PTT_META_AGENT_EXPERIMENTS_ENABLED",
    "PTT_META_AGENT_AUDIENCES_ENABLED",
    "PTT_META_AGENT_BANDIT_ENABLED",
    "NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED",
)
SERVER = GD3[:-1]
UI = GD3[-1]


class TestGd3Flags(unittest.TestCase):
    def test_exactly_the_16_names(self) -> None:
        self.assertEqual(len(GD3), 16)
        self.assertEqual(sorted(gd3_flag_names()), sorted(GD3))
        self.assertEqual(GD3_UI_FLAGS, (UI,))
        d_batch = {flag.name: flag.batch for flag in CATALOG if flag.batch.startswith("D")}
        self.assertEqual(sorted(d_batch), sorted(SERVER))
        self.assertEqual(
            d_batch,
            {
                "PTT_META_AGENT_CR_CORE_ENABLED": "D2",
                "PTT_META_AGENT_KILL_SWITCH_ENABLED": "D3",
                "PTT_META_AGENT_BREAKERS_ENABLED": "D4",
                "PTT_META_AGENT_WRITE_GATEWAY_ENABLED": "D4",
                "PTT_META_AGENT_POLICY_LIVE_ENABLED": "D5",
                "PTT_META_AGENT_CR_APPROVAL_ENABLED": "D6",
                "PTT_META_AGENT_EXECUTOR_ENABLED": "D7",
                "PTT_META_AGENT_ROLLBACK_ENABLED": "D8",
                "PTT_META_AGENT_TOKEN_ROTATION_ENABLED": "D9",
                "PTT_META_AGENT_L2_AUTO_ENABLED": "D10",
                "PTT_META_AGENT_L3_PLAYBOOKS_ENABLED": "D10",
                "PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED": "D11",
                "PTT_META_AGENT_AUDIENCES_ENABLED": "D12",
                "PTT_META_AGENT_EXPERIMENTS_ENABLED": "D12",
                "PTT_META_AGENT_BANDIT_ENABLED": "D12",
            },
        )

    def test_default_off_and_zero_is_off(self) -> None:
        with patch.dict(os.environ, {}, clear=True):
            for name in SERVER:
                self.assertFalse(flag_enabled(name), name)
                self.assertFalse(flag_enabled(name, {name: "0"}), name)
                self.assertFalse(flag_enabled(name, {name: "off"}), name)

    def test_each_flag_turns_on_by_its_own_variable_only(self) -> None:
        for name in SERVER:
            with patch.dict(os.environ, {name: "1"}, clear=True):
                self.assertTrue(flag_enabled(name), name)
                for other in SERVER:
                    if other != name:
                        self.assertFalse(flag_enabled(other), f"{name} turned on {other}")
                self.assertFalse(kill_k0_engaged())
            with patch.dict(os.environ, {name: "0"}, clear=True):
                self.assertFalse(flag_enabled(name), name)

    def test_ui_flag_is_not_a_server_flag(self) -> None:
        self.assertFalse(flag_enabled(UI, {UI: "1"}))

    def test_kill_k0_default_off_and_truthy_values(self) -> None:
        self.assertEqual(KILL_K0, "PTT_META_AGENT_KILL_K0")
        self.assertFalse(kill_k0_engaged({}))
        for raw in ("0", "", "no", "off", "2"):
            self.assertFalse(kill_k0_engaged({KILL_K0: raw}), raw)
        for raw in ("1", "true", " ON ", "yes"):
            self.assertTrue(kill_k0_engaged({KILL_K0: raw}), raw)
        all_on = {name: "1" for name in SERVER}
        self.assertFalse(kill_k0_engaged(all_on))

    def test_docs_and_env_examples_list_every_gd3_name_off(self) -> None:
        doc = (ROOT / "docs/meta-agent-flags.md").read_text(encoding="utf-8")
        api_env = (ROOT / "services/ptt-crm-api/.env.example").read_text(encoding="utf-8")
        web_env = (ROOT / "services/ops-web/.env.example").read_text(encoding="utf-8")
        for name in GD3:
            self.assertIn(f"`{name}`", doc)
        for name in SERVER:
            self.assertIn(f"{name}=0", api_env)
            self.assertNotRegex(api_env, rf"(?m)^{name}=(?!0$)")
        self.assertIn(f"{UI}=0", web_env)
        self.assertNotRegex(web_env, rf"(?m)^{UI}=(?!0$)")
        self.assertIn(f"{KILL_K0}=0", api_env)
        self.assertIn("KILL_K0", doc)
        self.assertRegex(doc, r"luôn có hiệu lực")

    def test_ops_web_reads_the_ui_flag_default_off(self) -> None:
        source = (ROOT / "services/ops-web/src/lib/meta-agent/flags.ts").read_text(encoding="utf-8")
        self.assertRegex(source, re.escape(f"on(process.env.{UI})"))


if __name__ == "__main__":
    unittest.main()
