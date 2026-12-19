"""Meta agent feature flags default OFF and match the NestJS catalog."""
from __future__ import annotations

import os
import re
import unittest
from pathlib import Path
from unittest.mock import patch

from ptt_meta.agent_flags import CATALOG, flag_enabled, is_agent_flag_name

ROOT = Path(__file__).resolve().parents[1]
TS_FLAGS = ROOT / "services/ptt-crm-api/src/meta-agent/meta-agent-flags.ts"
FLAGS_DOC = ROOT / "docs/meta-agent-flags.md"
ENV_EXAMPLE = ROOT / "services/ptt-crm-api/.env.example"
_TS_FLAG = re.compile(
    r'\{\s*name:\s*"(PTT_META_AGENT_[A-Z0-9_]+_ENABLED)"\s*,\s*batch:\s*"((?:B|C|D)\d+)"\s*\}'
)


class TestAgentFlags(unittest.TestCase):
    def test_catalog_names_match_the_rule(self) -> None:
        self.assertGreaterEqual(len(CATALOG), 1)
        seen: set[str] = set()
        for flag in CATALOG:
            self.assertTrue(is_agent_flag_name(flag.name))
            self.assertNotIn(flag.name, seen)
            seen.add(flag.name)

    def test_missing_and_unknown_are_off(self) -> None:
        for flag in CATALOG:
            self.assertFalse(flag_enabled(flag.name, {}))
        self.assertFalse(
            flag_enabled(
                "PTT_META_AGENT_NOT_A_REAL_FLAG_ENABLED",
                {"PTT_META_AGENT_NOT_A_REAL_FLAG_ENABLED": "1"},
            )
        )
        self.assertFalse(flag_enabled("PTT_META_ALERTS_ENABLED", {"PTT_META_ALERTS_ENABLED": "1"}))
        self.assertFalse(is_agent_flag_name("PTT_META_ALERTS_ENABLED"))

    def test_truthy_and_falsy_values(self) -> None:
        name = "PTT_META_AGENT_GATEWAY_ENABLED"
        for raw in ("1", "true", "TRUE", "yes", "on", "  On  "):
            self.assertTrue(flag_enabled(name, {name: raw}), raw)
        for raw in ("0", "false", "no", "off", "", " ", "2", "maybe"):
            self.assertFalse(flag_enabled(name, {name: raw}), raw)

    def test_read_does_not_mutate_environ(self) -> None:
        before = os.environ.get("PTT_META_AGENT_GATEWAY_ENABLED")
        flag_enabled("PTT_META_AGENT_GATEWAY_ENABLED", {})
        self.assertEqual(os.environ.get("PTT_META_AGENT_GATEWAY_ENABLED"), before)

    def test_process_env_can_enable_one_flag_only(self) -> None:
        name = "PTT_META_AGENT_SAC_AUDIT_ENABLED"
        with patch.dict(os.environ, {name: "1"}, clear=False):
            self.assertTrue(flag_enabled(name))
            self.assertFalse(flag_enabled("PTT_META_AGENT_GATEWAY_ENABLED", {}))

    def test_nestjs_catalog_matches(self) -> None:
        text = TS_FLAGS.read_text(encoding="utf-8")
        pairs = _TS_FLAG.findall(text)
        self.assertEqual(pairs, [(flag.name, flag.batch) for flag in CATALOG])

    def test_docs_and_env_example_list_every_flag_off(self) -> None:
        doc = FLAGS_DOC.read_text(encoding="utf-8")
        example = ENV_EXAMPLE.read_text(encoding="utf-8")
        for flag in CATALOG:
            self.assertIn(flag.name, doc)
            self.assertIn(f"{flag.name}=0", example)
            self.assertNotIn(f"{flag.name}=1", example)


if __name__ == "__main__":
    unittest.main()
