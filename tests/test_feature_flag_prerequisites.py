"""Prerequisite engine for enabling Meta Agent flags. Readers are injected; no network."""
from __future__ import annotations

import unittest

from ptt_meta.feature_flag_prerequisites import evaluate_prerequisites, flags_depending_on


def _reader(**overrides):
    state = {
        "flags": {},
        "migrations": set(),
        "secrets": {},
        "tesseract_langs": set(),
        "storage_ok": False,
        "media_https": False,
        "pilot_ids": [],
        "write_accounts": [],
        "qc12_owner": "",
        "k0_active": False,
        "k6_active": False,
        "cpql_days": 0,
        "roas_days": 0,
        "attestations": {},
    }
    state.update(overrides)
    return state


class PrerequisiteEngineTest(unittest.TestCase):
    def test_image_check_needs_compliance_and_claim_verifier(self) -> None:
        report = evaluate_prerequisites(
            "PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED",
            _reader(flags={"PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED": True}),
        )
        missing = {item["id"] for item in report if item["blocking"] and not item["ok"]}
        self.assertIn("flag:PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED", missing)
        self.assertIn("tesseract_vie_eng", missing)

    def test_publish_real_lists_blocking_gaps(self) -> None:
        report = evaluate_prerequisites("PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED", _reader())
        missing = {item["id"] for item in report if item["blocking"] and not item["ok"]}
        for flag in (
            "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED",
            "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED",
            "PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED",
            "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED",
            "PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED",
            "PTT_META_AGENT_CONTENT_KILL_K6_ENABLED",
        ):
            self.assertIn("flag:" + flag, missing)
        self.assertIn("pilot_target_ids", missing)
        blocked = evaluate_prerequisites(
            "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED",
            _reader(k0_active=True),
        )
        self.assertIn("k0_clear", {item["id"] for item in blocked if item["blocking"] and not item["ok"]})

    def test_kpi_recommend_needs_maturity_and_sibling_flags(self) -> None:
        report = evaluate_prerequisites(
            "PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED",
            _reader(
                flags={
                    "PTT_META_AGENT_CRM_CPQL_ENABLED": True,
                    "PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED": True,
                    "PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED": True,
                },
                cpql_days=7,
                roas_days=10,
            ),
        )
        missing = {item["id"] for item in report if item["blocking"] and not item["ok"]}
        self.assertIn("roas_maturity_30", missing)
        self.assertNotIn("cpql_maturity_7", missing)

    def test_ready_image_check_has_no_blocking_gap(self) -> None:
        report = evaluate_prerequisites(
            "PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED",
            _reader(
                flags={
                    "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED": True,
                    "PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED": True,
                },
                migrations={
                    "content-gd1-schema",
                    "content-e2-planning",
                    "content-e3-generation",
                    "content-e4-compliance",
                    "content-e5-assets",
                    "content-e6-approval",
                    "content-e7-channels",
                    "content-e8-publish-queue",
                    "content-e9-safety-takedown",
                    "content-e10-insights-boost",
                    "content-e11-ca1-auto",
                },
                tesseract_langs={"vie", "eng"},
                storage_ok=True,
                media_https=True,
                attestations={"meta_app_review": True},
            ),
        )
        blocking = [item for item in report if item["blocking"] and not item["ok"]]
        self.assertEqual(blocking, [])

    def test_turning_parent_off_lists_enabled_dependents(self) -> None:
        enabled = {
            "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED": True,
            "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED": True,
            "PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED": True,
        }
        dependents = [name for name in flags_depending_on("PTT_META_AGENT_CONTENT_PUBLISH_ENABLED") if enabled.get(name)]
        self.assertEqual(
            dependents,
            [
                "PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED",
                "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED",
            ],
        )

    def test_cascade_dependents_of_publish(self) -> None:
        dependents = flags_depending_on("PTT_META_AGENT_CONTENT_PUBLISH_ENABLED")
        self.assertIn("PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED", dependents)
        self.assertIn("PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED", dependents)

    def test_cascade_is_transitive(self) -> None:
        executor = flags_depending_on("PTT_META_AGENT_EXECUTOR_ENABLED")
        self.assertIn("PTT_META_AGENT_L2_AUTO_ENABLED", executor)
        self.assertIn("PTT_META_AGENT_L3_PLAYBOOKS_ENABLED", executor)
        self.assertIn("PTT_META_AGENT_GD3_REAL_WRITE_ENABLED", executor)
        compliance = flags_depending_on("PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED")
        for name in (
            "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED",
            "PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED",
            "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED",
            "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED",
            "PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED",
            "PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED",
            "PTT_META_AGENT_CONTENT_KILL_K6_ENABLED",
        ):
            self.assertIn(name, compliance)


if __name__ == "__main__":
    unittest.main()
