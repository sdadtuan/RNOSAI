"""GĐ3 hotfix AC-27 (no DB): an ad / ad set CR without its parent campaign is still caught by EXPERIMENT_LOCK, from
the parents found in daily_performance (store.performance in memory). No network, no model, no Meta."""
from __future__ import annotations

import unittest
from typing import Any
from unittest import mock as umock

from ptt_meta import creative_bandit as cb
from ptt_meta import experiments as ex
from ptt_meta.change_requests import ChangeItem
from ptt_meta.cr_approvals import CrApprovalError as ApprovalError
from ptt_meta.cr_approvals import approve_change_request
from ptt_meta.executor import execute_change_request
from ptt_meta.gd3_ledger import EXPERIMENT_KEY, append
from tests.meta_agent_gd3_d7_support import ACT, CLIENT, DAY, OTHER, TENANT, fresh
from tests.test_meta_agent_gd3_d12 import BANDIT, EXPERIMENTS, BANDIT_PARAMS, ExperimentBase, adset

# The running test of ExperimentBase: campaign cmp-1, arms as-1 / as-2.


def perf(ad: str | None, adset_id: str, campaign: str, *, tenant: str = TENANT, client: str = CLIENT,
         level: str = "ad") -> dict[str, Any]:
    return {"tenant_id": tenant, "client_id": client, "insight_level": level, "external_ad_id": ad,
            "external_adset_id": adset_id, "external_campaign_id": campaign}


class AncestryBase(ExperimentBase):
    def pause_ad(self, key: str, ad: str, **kw: Any) -> str:
        return self.create([ChangeItem("ad", ad, "ACTIVE", "PAUSED")], key=key, action="pause_ad", source="human",
                           submitted_by="m1", **kw)

    def lock(self, cr: str) -> dict[str, Any] | None:
        found = [c for c in self.last_checks(cr) if c.get("rule_id") == "EXPERIMENT_LOCK"]
        return found[0] if found else None

    def step12(self, cr: str) -> dict[str, Any]:
        return [c for c in self.last_checks(cr) if c["step"] == 12][0]

    def facts(self, cr: str) -> dict[str, Any] | None:
        with self.repo.unit(TENANT) as unit:
            row = dict(self.row(cr))
            return ex.lock_facts(unit, row, self.items(cr), self.env)


class TestAncestryLock(AncestryBase):
    def test_ad_without_parent_is_locked_at_create_approve_and_pre_execute(self) -> None:
        self.store.performance.extend([perf("ad-9", "as-1", "cmp-1"), perf("ad-9c", "as-1", "cmp-1")])
        pending = self.pause_ad("pending", "ad-9")
        self.walk(pending, "POLICY_CHECK", "PENDING_APPROVAL")
        scheduled = self.pause_ad("scheduled", "ad-9b")
        self.store.performance.append(perf("ad-9b", "as-2", "cmp-1"))
        self.walk(scheduled, "POLICY_CHECK", "PENDING_APPROVAL", "APPROVED", "SCHEDULED")
        self.assertEqual(self.row(pending)["external_campaign_id"], "ad-9")
        exp_id = self.running()
        created = self.pause_ad("created", "ad-9c")
        self.assertEqual(self.policy(created), "REJECTED_BY_POLICY")
        lock = self.lock(created)
        self.assertEqual((lock["result"], lock["reason_code"], lock["experiment_ids"]),
                         ("FAIL", "E_EXPERIMENT_ACTIVE", [exp_id]))
        with self.assertRaises(ApprovalError) as caught:
            approve_change_request(self.repo, tenant_id=TENANT, cr_id=pending, actor_id="p1", action={},
                                   context=fresh(), environ=self.env, now=self.clock(), stores={"write_gate": self.gate})
        self.assertEqual(caught.exception.code, "approval_blocked_by_policy")
        out = execute_change_request(self.repo, tenant_id=TENANT, cr_id=scheduled, gate=self.new_gate(),
                                     fresh_facts=fresh(), environ=self.env, now=self.clock())
        self.assertEqual(out.status, "ON_HOLD")
        self.assertEqual(self.mock.calls, [])
        self.assertEqual(self.lock(scheduled)["reason_code"], "E_EXPERIMENT_ACTIVE")
        self.stop(exp_id)
        free = self.pause_ad("after-stop", "ad-9c")
        self.assertNotEqual(self.policy(free), "REJECTED_BY_POLICY")
        self.assertIsNone(self.lock(free))

    def test_targets_hold_the_parents_and_a_wrong_parent_never_narrows(self) -> None:
        self.store.performance.extend([perf("ad-9", "as-1", "cmp-1"), perf("ad-9", "as-1", "cmp-1"),
                                       perf("ad-9", "as-7", "cmp-7")])
        exp_id = self.running()
        for key, kw in (("none", {}), ("wrong", {"campaign_id": "cmp-other"}), ("blank", {"campaign_id": " "})):
            with self.subTest(parent=key):
                cr = self.pause_ad(f"wrong-{key}", "ad-9", **kw)
                facts = self.facts(cr)
                self.assertEqual((facts["read"], facts["active"], facts["ancestry"]), (True, [exp_id], "resolved"))
                self.assertEqual(facts["ancestors"], ["as-1", "as-7", "cmp-1", "cmp-7"])
                self.assertIn("as-1", facts["objects"])
                self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")

    def test_adset_of_a_running_campaign_that_is_not_an_arm(self) -> None:
        self.store.performance.append(perf(None, "as-9", "cmp-1", level="adset"))
        exp_id = self.running()
        cr = self.budget("sibling", oid="as-9")
        self.assertEqual(self.row(cr)["external_campaign_id"], "as-9")
        self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
        self.assertEqual(self.lock(cr)["experiment_ids"], [exp_id])

    def test_ad_outside_any_test_and_unresolved_ad_are_not_locked(self) -> None:
        self.store.performance.append(perf("ad-out", "as-5", "cmp-5"))
        self.running()
        outside = self.pause_ad("outside", "ad-out")
        self.assertNotEqual(self.policy(outside), "REJECTED_BY_POLICY")
        self.assertIsNone(self.lock(outside))
        self.assertEqual(self.facts(outside)["ancestry"], "resolved")
        unknown = self.pause_ad("unknown", "ad-new")
        self.assertNotEqual(self.policy(unknown), "REJECTED_BY_POLICY")
        facts = self.facts(unknown)
        self.assertEqual((facts["ancestry"], facts["unresolved"], facts["running"]), ("unresolved", ["ad-new"], 1))
        guard = self.step12(unknown)
        self.assertEqual((guard["result"], guard["experiment_ancestry_unresolved"]), ("WARN", ["ad-new"]))
        self.assertNotEqual(guard.get("reason_code"), "E_EXPERIMENT_ACTIVE")

    def test_unresolved_without_a_running_test_adds_nothing(self) -> None:
        self.design()
        cr = self.pause_ad("idle", "ad-new")
        with umock.patch.object(ex, "_ancestry_rows", side_effect=AssertionError("not read")):
            self.assertNotEqual(self.policy(cr), "REJECTED_BY_POLICY")
            facts = self.facts(cr)
        self.assertIsNone(self.lock(cr))
        self.assertNotIn("experiment_ancestry_unresolved", self.step12(cr))
        self.assertEqual((facts["running"], facts["ancestry"]), (0, "not_needed"))

    def test_tenant_b_rows_neither_lock_nor_unlock_tenant_a(self) -> None:
        self.store.performance.extend([perf("ad-b", "as-1", "cmp-1", tenant=OTHER),
                                       perf("ad-a", "as-other", "cmp-other", tenant=OTHER),
                                       perf("ad-a", "as-1", "cmp-1")])
        self.running()
        only_b = self.pause_ad("only-b", "ad-b")
        self.assertNotEqual(self.policy(only_b), "REJECTED_BY_POLICY")
        self.assertEqual(self.facts(only_b)["ancestry"], "unresolved")
        both = self.pause_ad("both", "ad-a")
        self.assertEqual(self.policy(both), "REJECTED_BY_POLICY")
        self.assertNotIn("as-other", self.facts(both)["ancestors"])

    def test_other_client_rows_are_ignored(self) -> None:
        self.store.performance.append(perf("ad-c", "as-1", "cmp-1", client="d7000000-0000-4000-8000-0000000000cb"))
        self.running()
        cr = self.pause_ad("other-client", "ad-c")
        self.assertNotEqual(self.policy(cr), "REJECTED_BY_POLICY")

    def test_ancestry_read_error_fails_closed(self) -> None:
        self.running()
        cr = self.pause_ad("broken", "ad-9")
        with umock.patch.object(ex, "_ancestry_rows", side_effect=RuntimeError("permission denied")):
            self.assertEqual(self.facts(cr), {"read": False, "active": [], "objects": []})
            self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
        self.assertEqual(self.lock(cr)["reason_code"], "E_EXPERIMENT_ACTIVE")

    def test_campaign_level_cr_does_not_read_ancestry(self) -> None:
        self.running()
        cr = self.create([ChangeItem("campaign", "cmp-9", 100, 95)], key="campaign", source="human",
                         submitted_by="m1")
        with umock.patch.object(ex, "_ancestry_rows", side_effect=AssertionError("not read")):
            facts = self.facts(cr)
        self.assertEqual((facts["ancestry"], facts["ancestors"]), ("not_needed", []))

    def test_flag_off_reads_nothing_and_adds_no_check(self) -> None:
        self.store.performance.append(perf("ad-9", "as-1", "cmp-1"))
        self.running()
        self.env.pop(EXPERIMENTS)
        cr = self.pause_ad("off", "ad-9")
        with umock.patch.object(ex, "_ancestry_rows", side_effect=AssertionError("not read")):
            self.assertIsNone(self.facts(cr))
            self.policy(cr)
        self.assertIsNone(self.lock(cr))


class TestBanditPauseOnArm(AncestryBase):
    def test_bandit_pause_of_an_arm_ad_is_locked(self) -> None:
        self.env[BANDIT] = "1"
        self.store.performance.extend([perf("as-1-ad2", "as-1", "cmp-1"), perf("as-1-ad1", "as-1", "cmp-1")])
        exp_id = self.running()
        out = cb.run_bandit(self.repo, self.data, tenant_id=TENANT, actor="m1",
                            spec={"idempotency_key": "bandit-arm", "client_id": CLIENT, "ad_account_id": ACT, "seed": 11,
                                  "adsets": [{"adset_id": "as-1"}]},
                            inputs=lambda unit, specs, now: [adset()], params=BANDIT_PARAMS,
                            facts=lambda r, i: fresh(), stores={"write_gate": self.gate}, environ=self.env,
                            now=self.clock())
        self.assertEqual([(c["ad_id"], c["status"]) for c in out["crs"]], [("as-1-ad2", "REJECTED_BY_POLICY")])
        cr = out["crs"][0]["cr_id"]
        self.assertEqual(self.row(cr)["external_campaign_id"], "as-1-ad2")
        self.assertEqual((self.lock(cr)["reason_code"], self.lock(cr)["experiment_ids"]),
                         ("E_EXPERIMENT_ACTIVE", [exp_id]))


class TestFoldUnknownKind(AncestryBase):
    def test_unknown_kind_after_designed_fails_closed(self) -> None:
        exp = self.design()
        with self.repo.unit(TENANT) as unit:
            append(unit, EXPERIMENT_KEY, object_id=exp["id"], kind="renamed", actor_id="x", at=DAY, client_id=CLIENT,
                   scope="account", scope_id=ACT)
            with self.assertRaises(ex.LedgerError):
                ex.fold(ex.records(unit, EXPERIMENT_KEY))
        cr = self.budget("after-junk", oid="as-unrelated")
        self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
        self.assertEqual(self.lock(cr)["reason_code"], "E_EXPERIMENT_ACTIVE")


if __name__ == "__main__":
    unittest.main()
