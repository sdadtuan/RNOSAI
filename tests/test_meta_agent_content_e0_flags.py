"""E0: the 15 Content Agent flags exist in Python, Nest, ops-web and the docs, default OFF, turn on only by their own
variable, and leave the ads flags (CATALOG, flag_enabled) exactly as they were."""
from __future__ import annotations

import os
import re
import unittest
from pathlib import Path
from unittest.mock import patch

from ptt_meta.agent_flags import (
    CATALOG,
    CONTENT_CATALOG,
    CONTENT_UI_FLAGS,
    GD3_UI_FLAGS,
    content_flag_enabled,
    content_flag_names,
    flag_enabled,
    gd3_flag_names,
    is_agent_flag_name,
    kill_k0_engaged,
)

ROOT = Path(__file__).resolve().parents[1]
TS_FLAGS = ROOT / "services/ptt-crm-api/src/meta-agent/meta-agent-flags.ts"
WEB_FLAGS = ROOT / "services/ops-web/src/lib/meta-agent/flags.ts"
FLAGS_DOC = ROOT / "docs/meta-agent-flags.md"
SERVER = (
    "PTT_META_AGENT_CONTENT_PLANNING_ENABLED",
    "PTT_META_AGENT_CONTENT_GENERATION_ENABLED",
    "PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED",
    "PTT_META_AGENT_ASSET_GENERATION_ENABLED",
    "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED",
    "PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED",
    "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED",
    "PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED",
    "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED",
    "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED",
    "PTT_META_AGENT_CONTENT_KILL_K6_ENABLED",
    "PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED",
    "PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED",
    "PTT_META_AGENT_CONTENT_ENGAGEMENT_ENABLED",
    "PTT_META_AGENT_CONTENT_AUTO_REPLY_ENABLED",
)
UI = "NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED"
_TS_ENTRY = re.compile(r'\{\s*name:\s*"(PTT_META_AGENT_[A-Z0-9_]+_ENABLED)"\s*,\s*batch:\s*"(TC\d+)"\s*\}')


class TestContentFlags(unittest.TestCase):
    def test_exactly_the_14_server_names_and_one_page_flag(self) -> None:
        self.assertEqual(tuple(flag.name for flag in CONTENT_CATALOG), SERVER)
        self.assertEqual(len(set(SERVER)), 15)
        self.assertEqual(CONTENT_UI_FLAGS, (UI,))
        self.assertEqual(content_flag_names(), SERVER + (UI,))
        for flag in CONTENT_CATALOG:
            self.assertTrue(is_agent_flag_name(flag.name), flag.name)
            self.assertRegex(flag.name, r"^PTT_META_AGENT_[A-Z0-9_]+_ENABLED$")
            self.assertRegex(flag.batch, r"^TC\d+$")
        self.assertFalse(is_agent_flag_name(UI))

    def test_default_off_and_falsy_values_are_off(self) -> None:
        with patch.dict(os.environ, {}, clear=True):
            for name in SERVER:
                self.assertFalse(content_flag_enabled(name), name)
                for raw in ("0", "false", "no", "off", "", " ", "2", "maybe"):
                    self.assertFalse(content_flag_enabled(name, {name: raw}), (name, raw))
            self.assertFalse(content_flag_enabled(UI, {UI: "1"}), "the page flag is not a server flag")

    def test_each_flag_turns_on_by_its_own_variable_only(self) -> None:
        for name in SERVER:
            for raw in ("1", "true", " ON ", "yes"):
                with patch.dict(os.environ, {name: raw}, clear=True):
                    self.assertTrue(content_flag_enabled(name), (name, raw))
                    for other in SERVER:
                        if other != name:
                            self.assertFalse(content_flag_enabled(other), f"{name} turned on {other}")

    def test_unknown_and_ads_names_are_off_for_the_content_reader(self) -> None:
        self.assertFalse(content_flag_enabled("PTT_META_AGENT_CONTENT_NOT_A_FLAG_ENABLED",
                                              {"PTT_META_AGENT_CONTENT_NOT_A_FLAG_ENABLED": "1"}))
        for flag in CATALOG:
            self.assertFalse(content_flag_enabled(flag.name, {flag.name: "1"}), flag.name)


class TestAdsFlagsUnchanged(unittest.TestCase):
    def test_ads_catalog_is_untouched(self) -> None:
        self.assertEqual(len(CATALOG), 52)
        self.assertEqual({flag.batch[0] for flag in CATALOG}, {"B", "C", "D"})
        self.assertFalse({flag.name for flag in CATALOG} & set(SERVER))
        self.assertFalse([flag.name for flag in CATALOG if "CONTENT" in flag.name])
        self.assertEqual(len(gd3_flag_names()), 16)
        self.assertEqual(GD3_UI_FLAGS, ("NEXT_PUBLIC_PTT_META_AGENT_GD3_ENABLED",))

    def test_content_flags_on_change_no_ads_flag(self) -> None:
        all_content_on = {name: "1" for name in SERVER + (UI,)}
        for flag in CATALOG:
            self.assertFalse(flag_enabled(flag.name, all_content_on), flag.name)
        for name in SERVER:
            self.assertFalse(flag_enabled(name, {name: "1"}), "flag_enabled() does not read content names")
        self.assertFalse(kill_k0_engaged(all_content_on))

    def test_ads_flags_on_change_no_content_flag(self) -> None:
        all_ads_on = {flag.name: "1" for flag in CATALOG}
        all_ads_on["PTT_META_AGENT_KILL_K0"] = "1"
        for name in SERVER:
            self.assertFalse(content_flag_enabled(name, all_ads_on), name)


class TestContentFlagsEverywhere(unittest.TestCase):
    def test_nest_catalog_matches_python(self) -> None:
        text = TS_FLAGS.read_text(encoding="utf-8")
        self.assertEqual(_TS_ENTRY.findall(text), [(flag.name, flag.batch) for flag in CONTENT_CATALOG])
        self.assertIn(f'META_AGENT_CONTENT_UI_FLAGS: readonly string[] = ["{UI}"]', text)

    def test_ops_web_reads_the_page_flag_default_off_and_only_the_e2_pages_use_it(self) -> None:
        source = WEB_FLAGS.read_text(encoding="utf-8")
        self.assertIn("NEXT_PUBLIC_PTT_META_AGENT_CONTENT_ENABLED", source)
        self.assertIn("metaAgentContentEnabled", source)
        self.assertIn("return TRUTHY.includes((value ?? '0').trim().toLowerCase());", source)
        users = sorted(str(path.relative_to(ROOT)) for path in (ROOT / "services/ops-web/src").rglob("*.ts*")
                       if path != WEB_FLAGS and "metaAgentContentEnabled" in path.read_text(encoding="utf-8"))
        # E0 added no page. E2 put the two planning pages and their menu entries behind the flag.
        self.assertEqual(users, [
            "services/ops-web/src/components/meta-agent/ContentApprovalScreen.tsx",
            "services/ops-web/src/components/meta-agent/ContentCa1AutoScreen.tsx",
            "services/ops-web/src/components/meta-agent/ContentChannelsScreen.tsx",
            "services/ops-web/src/components/meta-agent/ContentGenerationScreen.tsx",
            "services/ops-web/src/components/meta-agent/ContentInsightsScreen.tsx",
            "services/ops-web/src/components/meta-agent/ContentPlanningScreens.tsx",
            "services/ops-web/src/components/meta-agent/ContentPublishScreen.tsx",
            "services/ops-web/src/components/ops-nav-meta-agent.ts",
            "services/ops-web/src/lib/meta-agent/content-generation.spec.ts",
            "services/ops-web/src/lib/meta-agent/content-planning.spec.ts",
        ])

    def test_docs_list_every_name_off(self) -> None:
        doc = FLAGS_DOC.read_text(encoding="utf-8")
        for name in SERVER + (UI,):
            self.assertRegex(doc, rf"\| `{name}` \| OFF \|")

    def test_only_e2_planning_reads_a_content_flag(self) -> None:
        allowed = {
            ROOT / "ptt_meta/agent_flags.py",
            TS_FLAGS,
            ROOT / "services/ptt-crm-api/src/meta-agent/meta-agent-flags.service.ts",
            ROOT / "services/ptt-crm-api/src/meta-agent/meta-agent-flags.spec.ts",
        }
        readers: dict[str, set[str]] = {}
        for base, pattern in ((ROOT / "ptt_meta", "*.py"), (ROOT / "services/ptt-crm-api/src", "*.ts")):
            for path in base.rglob(pattern):
                if path in allowed:
                    continue
                text = path.read_text(encoding="utf-8")
                names = {name for name in SERVER if name in text}
                if names or "content_flag_enabled" in text or "contentFlagEnabled" in text or "isContentEnabled" in text:
                    readers[str(path.relative_to(ROOT))] = names
        # E2 wires planning. E3 wires generation and the claim verifier. E4 wires compliance. E5 wires assets.
        self.assertEqual(sorted(readers), [
            "ptt_meta/asset_generation/__init__.py",
            "ptt_meta/asset_generation/flags.py",
            "ptt_meta/asset_generation/worker.py",
            "ptt_meta/content_approval.py",
            "ptt_meta/content_approval_api.py",
            "ptt_meta/content_approval_worker.py",
            "ptt_meta/content_ca1_auto.py",
            "ptt_meta/content_channels.py",
            "ptt_meta/content_claim_verifier.py",
            "ptt_meta/content_compliance.py",
            "ptt_meta/content_compliance_api.py",
            "ptt_meta/content_generation.py",
            "ptt_meta/content_graph_http.py",
            "ptt_meta/content_image_checks.py",
            "ptt_meta/content_insights.py",
            "ptt_meta/content_insights_worker.py",
            "ptt_meta/content_kill.py",
            "ptt_meta/content_planning.py",
            "ptt_meta/content_publish.py",
            "ptt_meta/content_publish_worker.py",
            "ptt_meta/cr_api.py",
            "ptt_meta/feature_flag_prerequisites.py",
            "ptt_meta/feature_flag_runtime.py",
            "services/ptt-crm-api/src/feature-flags/feature-flag-catalog.spec.ts",
            "services/ptt-crm-api/src/feature-flags/feature-flag-catalog.ts",
            "services/ptt-crm-api/src/feature-flags/feature-flags.http.spec.ts",
            "services/ptt-crm-api/src/feature-flags/feature-flags.service.spec.ts",
            "services/ptt-crm-api/src/feature-flags/feature-flags.service.ts",
            "services/ptt-crm-api/src/http/json-body.spec.ts",
            "services/ptt-crm-api/src/meta-agent/content-approval/content-approval.http.spec.ts",
            "services/ptt-crm-api/src/meta-agent/content-approval/content-approval.rules.ts",
            "services/ptt-crm-api/src/meta-agent/content-assets/content-assets.http.spec.ts",
            "services/ptt-crm-api/src/meta-agent/content-assets/content-assets.rules.ts",
            "services/ptt-crm-api/src/meta-agent/content-ca1-auto/content-ca1-auto.http.spec.ts",
            "services/ptt-crm-api/src/meta-agent/content-ca1-auto/content-ca1-auto.rules.ts",
            "services/ptt-crm-api/src/meta-agent/content-channels/content-channels.http.spec.ts",
            "services/ptt-crm-api/src/meta-agent/content-channels/content-channels.rules.ts",
            "services/ptt-crm-api/src/meta-agent/content-compliance/content-compliance.http.spec.ts",
            "services/ptt-crm-api/src/meta-agent/content-compliance/content-compliance.rules.ts",
            "services/ptt-crm-api/src/meta-agent/content-generation/content-generation.http.spec.ts",
            "services/ptt-crm-api/src/meta-agent/content-generation/content-generation.rules.ts",
            "services/ptt-crm-api/src/meta-agent/content-insights/content-insights.http.spec.ts",
            "services/ptt-crm-api/src/meta-agent/content-insights/content-insights.rules.ts",
            "services/ptt-crm-api/src/meta-agent/content-planning/content-planning.http.spec.ts",
            "services/ptt-crm-api/src/meta-agent/content-planning/content-planning.pg.spec.ts",
            "services/ptt-crm-api/src/meta-agent/content-planning/content-planning.rules.spec.ts",
            "services/ptt-crm-api/src/meta-agent/content-planning/content-planning.rules.ts",
            "services/ptt-crm-api/src/meta-agent/content-publish/content-publish.http.spec.ts",
            "services/ptt-crm-api/src/meta-agent/content-publish/content-publish.rules.ts",
            "services/ptt-crm-api/src/meta-agent/content-safety/content-safety.http.spec.ts",
            "services/ptt-crm-api/src/meta-agent/content-safety/content-safety.rules.ts",
            "services/ptt-crm-api/src/portal/portal-content-approvals.http.spec.ts",
            "services/ptt-crm-api/src/portal/portal-feature-flags.controller.ts",
        ])
        allowed_names = {
            "PTT_META_AGENT_CONTENT_PLANNING_ENABLED",
            "PTT_META_AGENT_CONTENT_GENERATION_ENABLED",
            "PTT_META_AGENT_CONTENT_CLAIM_VERIFIER_ENABLED",
            "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED",
            "PTT_META_AGENT_CONTENT_IMAGE_CHECK_REAL_ENABLED",
            "PTT_META_AGENT_ASSET_GENERATION_ENABLED",
            "PTT_META_AGENT_CONTENT_APPROVAL_ENABLED",
            "PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED",
            "PTT_META_AGENT_CONTENT_COMPLIANCE_ENABLED",
            "PTT_META_AGENT_CONTENT_PUBLISH_ENABLED",
            "PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED",
            "PTT_META_AGENT_CONTENT_AUTO_REPLY_ENABLED",
            "PTT_META_AGENT_CONTENT_KILL_K6_ENABLED",
            "PTT_META_AGENT_CONTENT_INSIGHTS_ENABLED",
            "PTT_META_AGENT_CONTENT_CA1_AUTO_ENABLED",
        }
        for path, names in readers.items():
            self.assertLessEqual(names, allowed_names, path)


if __name__ == "__main__":
    unittest.main()
