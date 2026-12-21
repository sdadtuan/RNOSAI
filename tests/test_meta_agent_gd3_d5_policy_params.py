"""GĐ3 D5 part A: GĐ3 policy keys and per-level resolution of meta_policies (no DB)."""
from __future__ import annotations

import json
import unittest

from ptt_meta.policy_params import (
    GD3_POLICY_DEFAULTS,
    PLATFORM_AUTO_CAP_PCT,
    POLICY_DEFAULTS,
    STATUS_UNSET,
    InMemoryPolicyDocumentStore,
    PolicyDocument,
    flatten_policy_document,
    load_all_policy_defaults,
    load_policy_defaults,
    policy_param,
    resolve_policy_params,
)

TENANT = "d1000000-0000-4000-8000-00000000000a"
OTHER = "d1000000-0000-4000-8000-00000000000b"
CLIENT = "d1000000-0000-4000-8000-0000000000ca"
ACC = "act_1001"
ON = {"PTT_META_AGENT_POLICY_LIVE_ENABLED": "1"}


def doc(scope: str, scope_id: str | None, version: int, document: dict, *, active: bool = True,
        pid: str | None = None) -> PolicyDocument:
    return PolicyDocument(id=pid or f"{scope}-{scope_id}-{version}", scope=scope, scope_id=scope_id,
                          version=version, document=document, active=active)


class ExplodingStore:
    def list_active_policies(self, tenant_id: str):
        raise AssertionError("store must not be read while the live flag is off")


class TestGd3Keys(unittest.TestCase):
    def test_new_keys_readable_and_gd2_catalogue_unchanged(self) -> None:
        self.assertEqual(len(POLICY_DEFAULTS), 132)
        self.assertIs(load_policy_defaults(), POLICY_DEFAULTS)
        self.assertEqual(len(load_all_policy_defaults()), 132 + len(GD3_POLICY_DEFAULTS))
        self.assertEqual(policy_param("ad_rejection.max_resubmits_per_ad").value, 2)
        self.assertEqual(policy_param("ad_rejection.min_hours_between_resubmits").value, 24)
        self.assertTrue(policy_param("warmup.increase_requires_approval").value)
        for key in ("new_campaign.daily_budget_r4_threshold", "warmup.account_age_days", "warmup.daily_cap_schedule"):
            row = policy_param(key)
            self.assertIsNone(row.value, key)
            self.assertEqual(row.status, STATUS_UNSET)
        keys = [row.key for row in load_all_policy_defaults()]
        self.assertEqual(len(keys), len(set(keys)))

    def test_generated_json_for_the_api_is_untouched(self) -> None:
        from scripts.export_meta_policy_params import TARGET, render

        self.assertEqual(TARGET.read_text(encoding="utf-8"), render())
        self.assertEqual(len(json.loads(render())), 132)


class TestResolution(unittest.TestCase):
    def test_flag_off_returns_code_defaults_without_reading(self) -> None:
        resolved = resolve_policy_params(tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACC, store=ExplodingStore(),
                                         environ={})
        self.assertFalse(resolved.from_store)
        self.assertEqual(resolved.get("velocity.max_agent_crs_per_day_per_ad_account"), 10)
        self.assertEqual(resolved.source("velocity.max_agent_crs_per_day_per_ad_account").scope, "platform")
        self.assertIsNone(resolved.policy_version)

    def test_no_store_and_no_rows_use_defaults(self) -> None:
        self.assertFalse(resolve_policy_params(tenant_id=TENANT, environ=ON).from_store)
        empty = resolve_policy_params(tenant_id=TENANT, store=InMemoryPolicyDocumentStore(), environ=ON)
        self.assertEqual(empty.get("scaling.min_days_between_steps"), 3)
        self.assertEqual(empty.source("scaling.min_days_between_steps").scope, "platform")

    def test_override_order_platform_tenant_client_account_playbook(self) -> None:
        key = "velocity.max_agent_crs_per_day_per_ad_account"
        store = InMemoryPolicyDocumentStore()
        store.add(TENANT, doc("playbook", "PB-04", 1, {key: 5}))
        store.add(TENANT, doc("account", ACC, 1, {key: 6}))
        store.add(TENANT, doc("client", CLIENT, 1, {key: 7}))
        store.add(TENANT, doc("tenant", None, 1, {key: 8}))
        store.add(TENANT, doc("platform", None, 1, {key: 9}))
        full = resolve_policy_params(tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACC, playbook_code="PB-04",
                                     store=store, environ=ON)
        self.assertEqual(full.get(key), 5)
        self.assertEqual(full.source(key).scope, "playbook")
        self.assertEqual([s.scope for s in full.applied], ["platform", "tenant", "client", "account", "playbook"])
        no_pb = resolve_policy_params(tenant_id=TENANT, client_id=CLIENT, ad_account_id=ACC, store=store, environ=ON)
        self.assertEqual(no_pb.get(key), 6)
        other_acc = resolve_policy_params(tenant_id=TENANT, client_id=CLIENT, ad_account_id="act_2", store=store,
                                          environ=ON)
        self.assertEqual(other_acc.get(key), 7)
        self.assertEqual(other_acc.source(key).as_dict(), {"scope": "client", "policy_id": f"client-{CLIENT}-1",
                                                           "version": 1})

    def test_client_scoped_playbook_beats_bare_playbook(self) -> None:
        key = "scaling.min_days_between_steps"
        store = InMemoryPolicyDocumentStore()
        store.add(TENANT, doc("playbook", f"{CLIENT}:PB-14", 1, {key: 6}))
        store.add(TENANT, doc("playbook", "PB-14", 3, {key: 4}))
        resolved = resolve_policy_params(tenant_id=TENANT, client_id=CLIENT, playbook_code="PB-14", store=store,
                                         environ=ON)
        self.assertEqual(resolved.get(key), 6)

    def test_only_active_rows_and_highest_version(self) -> None:
        key = "scaling.min_days_between_steps"
        store = InMemoryPolicyDocumentStore()
        store.add(TENANT, doc("tenant", None, 1, {key: 4}))
        store.add(TENANT, doc("tenant", None, 3, {key: 6}))
        store.add(TENANT, doc("tenant", None, 4, {key: 9}, active=False))
        resolved = resolve_policy_params(tenant_id=TENANT, store=store, environ=ON)
        self.assertEqual(resolved.get(key), 6)
        self.assertEqual(resolved.policy_version, 3)

    def test_other_tenant_rows_are_not_used(self) -> None:
        key = "scaling.min_days_between_steps"
        store = InMemoryPolicyDocumentStore()
        store.add(OTHER, doc("tenant", None, 1, {key: 9}))
        self.assertEqual(resolve_policy_params(tenant_id=TENANT, store=store, environ=ON).get(key), 3)

    def test_platform_cap_cannot_be_raised(self) -> None:
        store = InMemoryPolicyDocumentStore()
        store.add(TENANT, doc("tenant", None, 1, {"risk.budget.auto_max_increase_pct": 15,
                                                  "scaling": {"max_step_pct": 10.01},
                                                  "risk.budget.auto_max_decrease_pct": 8}))
        resolved = resolve_policy_params(tenant_id=TENANT, store=store, environ=ON)
        self.assertEqual(resolved.get("risk.budget.auto_max_increase_pct"), PLATFORM_AUTO_CAP_PCT)
        self.assertEqual(resolved.get("scaling.max_step_pct"), PLATFORM_AUTO_CAP_PCT)
        self.assertEqual(resolved.get("risk.budget.auto_max_decrease_pct"), 8)
        self.assertEqual(sorted(v["key"] for v in resolved.cap_violations),
                         ["risk.budget.auto_max_increase_pct", "scaling.max_step_pct"])
        bad = InMemoryPolicyDocumentStore()
        bad.add(TENANT, doc("tenant", None, 1, {"scaling.max_step_pct": "lots"}))
        self.assertEqual(resolve_policy_params(tenant_id=TENANT, store=bad, environ=ON).get("scaling.max_step_pct"), 10)

    def test_null_never_becomes_a_number_and_does_not_erase_upper_value(self) -> None:
        store = InMemoryPolicyDocumentStore()
        store.add(TENANT, doc("tenant", None, 1, {"scaling.min_days_between_steps": 5}))
        store.add(TENANT, doc("account", ACC, 1, {"scaling.min_days_between_steps": None,
                                                  "warmup": {"account_age_days": None}}))
        resolved = resolve_policy_params(tenant_id=TENANT, ad_account_id=ACC, store=store, environ=ON)
        self.assertEqual(resolved.get("scaling.min_days_between_steps"), 5)
        self.assertIsNone(resolved.get("warmup.account_age_days"))
        self.assertIsNone(resolved.get("new_campaign.daily_budget_r4_threshold"))
        self.assertIn("scaling.min_days_between_steps", resolved.null_ignored)
        cleared = InMemoryPolicyDocumentStore(store.rows)
        cleared.add(TENANT, doc("account", ACC, 2, {"_clear": ["scaling.min_days_between_steps"]}))
        self.assertIsNone(resolve_policy_params(tenant_id=TENANT, ad_account_id=ACC, store=cleared,
                                                environ=ON).get("scaling.min_days_between_steps"))

    def test_nested_and_dotted_documents_and_unknown_keys(self) -> None:
        found, unknown = flatten_policy_document({
            "velocity": {"min_hours_between_edits": {"budget": 48, "status": 0, "targeting": 72}},
            "learning.cooldown_days_after_significant_edit": 9,
            "new_campaign": {"daily_budget_r4_threshold": {"value": 5000000, "currency": "VND"}},
            "made_up": {"thing": 1},
            "_comment": "ignored",
        })
        self.assertEqual(found["velocity.min_hours_between_edits"]["budget"], 48)
        self.assertEqual(found["learning.cooldown_days_after_significant_edit"], 9)
        self.assertEqual(found["new_campaign.daily_budget_r4_threshold"], {"value": 5000000, "currency": "VND"})
        self.assertEqual(unknown, ["made_up.thing"])

    def test_bad_tenant_id_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            resolve_policy_params(tenant_id="nope", store=InMemoryPolicyDocumentStore(), environ=ON)


if __name__ == "__main__":
    unittest.main()
