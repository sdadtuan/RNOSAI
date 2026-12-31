"""Precedence for Meta Agent feature flags. No database and no network."""
from __future__ import annotations

import unittest

from ptt_meta.feature_flag_runtime import effective_flag, env_decision


class FeatureFlagPrecedenceTest(unittest.TestCase):
    def test_env_locked_off_wins_over_db_on(self) -> None:
        for raw in ("0", "false", "no", "off", "locked", " OFF "):
            result = effective_flag(
                "PTT_META_AGENT_CONTENT_PLANNING_ENABLED",
                {"PTT_META_AGENT_CONTENT_PLANNING_ENABLED": raw},
                db_enabled=True,
            )
            self.assertFalse(result.enabled, raw)
            self.assertEqual(result.source, "env_locked_off")

    def test_env_on_is_override_even_when_db_off(self) -> None:
        result = effective_flag(
            "PTT_META_AGENT_CONTENT_PLANNING_ENABLED",
            {"PTT_META_AGENT_CONTENT_PLANNING_ENABLED": "1"},
            db_enabled=False,
        )
        self.assertTrue(result.enabled)
        self.assertEqual(result.source, "env_override")

    def test_unset_env_uses_db_row(self) -> None:
        on = effective_flag("PTT_META_AGENT_CONTENT_PLANNING_ENABLED", {}, db_enabled=True)
        off = effective_flag("PTT_META_AGENT_CONTENT_PLANNING_ENABLED", {}, db_enabled=False)
        self.assertTrue(on.enabled)
        self.assertEqual(on.source, "db")
        self.assertFalse(off.enabled)
        self.assertEqual(off.source, "db")

    def test_missing_db_or_read_error_fails_closed(self) -> None:
        missing = effective_flag("PTT_META_AGENT_CONTENT_PLANNING_ENABLED", {}, db_enabled=None)
        failed = effective_flag(
            "PTT_META_AGENT_CONTENT_PLANNING_ENABLED",
            {},
            db_enabled=None,
            db_error=True,
        )
        self.assertFalse(missing.enabled)
        self.assertEqual(missing.source, "default_off")
        self.assertFalse(failed.enabled)
        self.assertEqual(failed.source, "default_off")

    def test_cr_api_portal_flag_stays_on_when_reader_is_installed(self) -> None:
        from ptt_meta.cr_api import _on
        from ptt_meta.feature_flag_runtime import install_flag_reader

        install_flag_reader(lambda tenant, name: False)
        try:
            self.assertTrue(_on("PTT_META_AGENT_PORTAL_SUMMARY_ENABLED", {"PTT_META_AGENT_PORTAL_SUMMARY_ENABLED": "1"}))
            self.assertFalse(_on("PTT_META_AGENT_PORTAL_SUMMARY_ENABLED", {}))
        finally:
            install_flag_reader(None)

    def test_env_decision_labels(self) -> None:
        self.assertEqual(env_decision("locked"), "locked_off")
        self.assertEqual(env_decision("yes"), "on")
        self.assertEqual(env_decision(""), "unset")
        self.assertEqual(env_decision(None), "unset")
        self.assertEqual(env_decision("maybe"), "locked_off")
        self.assertEqual(env_decision("disabled"), "locked_off")
        self.assertEqual(env_decision("STOP"), "locked_off")
        self.assertEqual(env_decision("falsee"), "locked_off")

    def test_malformed_env_does_not_fall_through_to_db(self) -> None:
        result = effective_flag(
            "PTT_META_AGENT_CONTENT_PLANNING_ENABLED",
            {"PTT_META_AGENT_CONTENT_PLANNING_ENABLED": "disabled"},
            db_enabled=True,
        )
        self.assertFalse(result.enabled)
        self.assertEqual(result.source, "env_locked_off")


if __name__ == "__main__":
    unittest.main()
