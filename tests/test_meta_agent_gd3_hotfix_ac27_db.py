"""GĐ3 hotfix AC-27 on Postgres: the experiment lock finds the ad set / campaign of an ad / ad set CR in
daily_performance (legacy RLS, real tenant context) as the D10 application role (LOGIN NOSUPERUSER NOBYPASSRLS).

Runs only when PTT_META_GD3_AC27_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, prepared like D12. Fake transports only; no key, no token, no network, no model.
"""
from __future__ import annotations

import json
import os
import unittest
import uuid
from datetime import timedelta
from typing import Any
from unittest import mock as umock

import tests.test_meta_agent_gd3_d10_db as d10
import tests.test_meta_agent_gd3_d12_db as d12
from ptt_meta import creative_bandit as cb
from ptt_meta import experiments as ex
from ptt_meta.change_requests import ChangeItem, create_change_request, transition_change_request
from ptt_meta.cr_approvals import CrApprovalError, approve_change_request
from ptt_meta.executor import execute_change_request
from ptt_meta.gd3_ledger import EXPERIMENT_KEY, append
from tests.test_meta_agent_gd3_d8_db import fresh

TENANT_A, TENANT_B, CLIENT_A = d10.TENANT_A, d10.TENANT_B, d10.CLIENT_A
EXPERIMENTS = "PTT_META_AGENT_EXPERIMENTS_ENABLED"


class TestNoHotfixMigration(unittest.TestCase):
    def test_no_hotfix_sql_file(self) -> None:
        sql_files = [p.name for d in (d10.ROOT / "docs" / "specs", d10.ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in sql_files if "ac27" in n.lower() or "hotfix" in n.lower()], [])


class _AncestryCase(d12._D12Case):
    @classmethod
    def setUpClass(cls) -> None:
        url = os.environ.get("PTT_META_GD3_AC27_TEST_DATABASE_URL", "").strip()
        if not url:
            raise unittest.SkipTest("PTT_META_GD3_AC27_TEST_DATABASE_URL is not set")
        with umock.patch.dict(os.environ, {"PTT_META_GD3_D12_TEST_DATABASE_URL": url}):
            super().setUpClass()

    def setUp(self) -> None:
        super().setUp()
        self.day = 0
        self.tag = uuid.uuid4().hex[:6]
        self.camp, self.arm_a, self.arm_b = self.oid("exp-c"), self.oid("arm-a"), self.oid("arm-b")

    def oid(self, name: str) -> str:
        return super().oid(f"{self.tag}-{name}")

    def perf(self, ad: str | None, adset: str, campaign: str, *, tenant: str = TENANT_A, level: str = "ad",
             impressions: int = 100, conversions: int = 1, reach: int = 100) -> None:
        # The older grain index (client, channel, campaign, adset, level, date) has no ad id: one day per row here.
        self.day += 1
        self.exec("INSERT INTO daily_performance (client_id, external_campaign_id, performance_date, impressions, "
                  "reach, conversions, insight_level, external_adset_id, external_ad_id, tenant_id) "
                  "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)", CLIENT_A, campaign,
                  (self.clock() - timedelta(days=self.day)).date(), impressions, reach, conversions, level, adset, ad,
                  tenant)

    def running(self) -> str:
        spec = {"client_id": CLIENT_A, "ad_account_id": self.acct, "campaign_id": self.camp,
                "hypothesis": "FAKE hypothesis", "variable": "creative", "primary_metric": "ctr", "baseline_rate": 0.05,
                "expected_daily_traffic_per_arm": 1000, "arms": [{"name": "A", "adset_id": self.arm_a},
                                                                 {"name": "B", "adset_id": self.arm_b}]}
        with self.repo().unit(TENANT_A) as unit:
            exp = ex.design_experiment(unit, spec=spec, actor=self.user("m1"), params=d12.PARAMS, now=self.clock(),
                                       environ=self.env)
        with self.repo().unit(TENANT_A) as unit:
            ex.start_experiment(unit, exp["id"], actor=self.user("p1"), now=self.clock(), environ=self.env)
        self.addCleanup(self.stop, exp["id"])
        return exp["id"]

    def stop(self, exp_id: str) -> None:
        with self.repo().unit(TENANT_A) as unit:
            if (ex.get_experiment(unit, exp_id) or {}).get("status") == ex.RUNNING:
                ex.stop_experiment(unit, exp_id, actor=self.user("p1"), reason="FAKE stop", now=self.clock(),
                                   environ={**self.env, EXPERIMENTS: "1"})

    def pause_cr(self, name: str, ad: str, **kw: Any) -> str:
        return create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("m1"), source="human",
            idempotency_key=self.key(f"cr-{name}"), items=[ChangeItem("ad", ad, "ACTIVE", "PAUSED")],
            action="pause_ad", ad_account_id=self.acct, currency="VND", account_timezone=d10.HCM, environ=self.env,
            **kw).change_request.id

    def walk(self, cr: str, *path: str) -> None:
        current = self.status(cr)
        for target in path:
            transition_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, from_state=current, to_state=target,
                                      idempotency_key=f"t:{target}", environ=d10.CR_ONLY)
            current = target

    def lock(self, cr: str) -> dict[str, Any] | None:
        found = [c for c in self.checks(cr) if c.get("rule_id") == "EXPERIMENT_LOCK"]
        return found[0] if found else None

    def step12(self, cr: str) -> dict[str, Any]:
        return [c for c in self.checks(cr) if c["step"] == 12][0]


class TestAncestryLockOnPostgres(_AncestryCase):
    def test_ad_without_parent_blocked_at_create_approve_and_pre_execute(self) -> None:
        ads = [self.oid(f"ad-{n}") for n in ("pending", "scheduled", "new")]
        for ad in ads:
            self.perf(ad, self.arm_a, self.camp)
        pending = self.pause_cr("pending", ads[0])
        self.assertEqual(self.policy(pending), "PENDING_APPROVAL")
        scheduled = self.pause_cr("scheduled", ads[1])
        self.walk(scheduled, "POLICY_CHECK", "PENDING_APPROVAL", "APPROVED", "SCHEDULED")
        self.assertEqual(self.one("SELECT external_campaign_id FROM campaign_write_requests WHERE id = %s",
                                  pending)[0], ads[0])
        exp_id = self.running()
        created = self.pause_cr("new", ads[2])
        self.assertEqual(self.policy(created), "REJECTED_BY_POLICY")
        lock = self.lock(created)
        self.assertEqual((lock["result"], lock["reason_code"], lock["experiment_ids"]),
                         ("FAIL", "E_EXPERIMENT_ACTIVE", [exp_id]))
        with self.assertRaises(CrApprovalError) as caught:
            approve_change_request(self.repo(), tenant_id=TENANT_A, cr_id=pending, actor_id=self.user("p1"),
                                   action={}, context=fresh(), environ=self.env, now=self.clock(),
                                   stores=self.dstores())
        self.assertEqual(caught.exception.code, "approval_blocked_by_policy")
        self.assertEqual(self.status(pending), "PENDING_APPROVAL")
        out = execute_change_request(self.repo(), tenant_id=TENANT_A, cr_id=scheduled, gate=self.gate,
                                     fresh_facts=fresh(), kill_switch_store=self.pks, breaker_store=self.pcb,
                                     environ=self.env, now=self.clock())
        self.assertEqual(out.status, "ON_HOLD")
        self.assertEqual(self.lock(scheduled)["reason_code"], "E_EXPERIMENT_ACTIVE")
        self.assertEqual((self.mock.calls, self.fake.calls), ([], []))
        self.stop(exp_id)
        free = self.pause_cr("after-stop", ads[2])
        self.assertNotEqual(self.policy(free), "REJECTED_BY_POLICY")
        self.assertIsNone(self.lock(free))

    def test_wrong_parent_from_the_caller_does_not_narrow(self) -> None:
        ad = self.oid("ad-wrong")
        self.perf(ad, self.arm_b, self.camp)
        self.running()
        cr = self.pause_cr("wrong", ad, campaign_id=self.oid("other-c"))
        self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
        self.assertEqual(self.lock(cr)["reason_code"], "E_EXPERIMENT_ACTIVE")

    def test_adset_in_the_running_campaign_that_is_not_an_arm(self) -> None:
        sibling = self.oid("sibling")
        self.perf(None, sibling, self.camp, level="adset")
        exp_id = self.running()
        cr = self.budget_cr("sibling", sibling)
        self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
        self.assertEqual(self.lock(cr)["experiment_ids"], [exp_id])

    def test_unrelated_ad_free_and_unknown_ad_warned_not_blocked(self) -> None:
        ad = self.oid("ad-out")
        self.perf(ad, self.oid("as-out"), self.oid("c-out"))
        self.running()
        outside = self.pause_cr("outside", ad)
        self.assertNotEqual(self.policy(outside), "REJECTED_BY_POLICY")
        self.assertIsNone(self.lock(outside))
        unknown = self.oid("ad-unknown")
        cr = self.pause_cr("unknown", unknown)
        self.assertNotEqual(self.policy(cr), "REJECTED_BY_POLICY")
        guard = self.step12(cr)
        self.assertEqual((guard["result"], guard["experiment_ancestry_unresolved"]), ("WARN", [unknown]))

    def test_tenant_b_rows_are_isolated(self) -> None:
        ad = self.oid("ad-b")
        self.perf(ad, self.arm_a, self.camp, tenant=TENANT_B)
        self.running()
        cr = self.pause_cr("tenant-b-row", ad)
        self.assertNotEqual(self.policy(cr), "REJECTED_BY_POLICY")
        self.assertEqual(self.step12(cr)["experiment_ancestry_unresolved"], [ad])
        conn, cur = self.tenant_b_cursor()
        cur.execute("SELECT COUNT(*) FROM daily_performance WHERE external_ad_id = %s", (ad,))
        self.assertEqual(cur.fetchone()[0], 1)
        cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
        cur.execute("SELECT COUNT(*) FROM daily_performance WHERE external_ad_id = %s", (ad,))
        self.assertEqual(cur.fetchone()[0], 0)
        conn.rollback()

    def test_ancestry_read_error_fails_closed_and_the_transaction_survives(self) -> None:
        ad = self.oid("ad-denied")
        self.perf(ad, self.oid("as-x"), self.oid("c-x"))
        self.running()
        self.exec(f"REVOKE SELECT ON daily_performance FROM {d10.APP_ROLE}")
        try:
            cr = self.pause_cr("denied", ad)
            self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
            self.assertEqual(self.lock(cr)["reason_code"], "E_EXPERIMENT_ACTIVE")
        finally:
            self.exec(f"GRANT SELECT ON daily_performance TO {d10.APP_ROLE}")

    def test_flag_off_has_no_experiment_lock(self) -> None:
        ad = self.oid("ad-off")
        self.perf(ad, self.arm_a, self.camp)
        self.running()
        self.env.pop(EXPERIMENTS)
        cr = self.pause_cr("off", ad)
        self.policy(cr)
        self.assertIsNone(self.lock(cr))
        self.assertNotIn("experiment_ancestry_unresolved", self.step12(cr))

    def test_unknown_ledger_kind_fails_closed(self) -> None:
        obj = self.key("junk-exp")
        with self.repo().unit(TENANT_A) as unit:
            for kind in ("designed", "renamed"):
                append(unit, EXPERIMENT_KEY, object_id=obj, kind=kind, actor_id="a1", at=self.clock(),
                       client_id=CLIENT_A, scope="account", scope_id=self.acct, data={"campaign_id": "FAKE"})
        try:
            cr = self.budget_cr("junk", self.oid("unrelated"))
            self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
            self.assertEqual(self.lock(cr)["reason_code"], "E_EXPERIMENT_ACTIVE")
        finally:
            self.exec("DELETE FROM meta_policies WHERE tenant_id = %s AND document->'meta_gd3_experiment'->>'object_id' "
                      "= %s", TENANT_A, obj)


class TestBanditArmOnPostgres(_AncestryCase):
    def test_bandit_pause_on_an_arm_ad_is_blocked(self) -> None:
        self.exec("INSERT INTO meta_entities (id, tenant_id, external_id, entity_type, learning_status) "
                  "VALUES (%s, %s, %s, 'adset', 'SUCCESS')", str(uuid.uuid4()), TENANT_A, self.arm_a)
        self.perf(f"{self.arm_a}-1", self.arm_a, self.camp, impressions=9000, conversions=90, reach=8000)
        self.perf(f"{self.arm_a}-2", self.arm_a, self.camp, impressions=9000, conversions=40, reach=2000)
        exp_id = self.running()
        specs = [{"adset_id": self.arm_a,
                  "ads": [{"ad_id": f"{self.arm_a}-1", "labels": d12.LABELS},
                          {"ad_id": f"{self.arm_a}-2", "labels": d12.LABELS}],
                  "candidates": [{"creative_submission_id": self.creative, "labels": {**d12.LABELS, "hook": "h2"}}]}]
        run = cb.run_bandit(self.repo(), self.data, tenant_id=TENANT_A, actor=self.user("m1"),
                            spec={"idempotency_key": self.key("run"), "client_id": CLIENT_A,
                                  "ad_account_id": self.acct, "seed": 2026, "adsets": specs},
                            inputs=lambda unit, s, now: cb.load_inputs_pg(unit.cur, unit.tenant, s, now),
                            params=d12.BANDIT_PARAMS, facts=lambda r, i: fresh(), stores=self.dstores(),
                            environ=self.env, now=self.clock(), audit_sink=self.sink)
        self.assertEqual([(c["ad_id"], c["status"]) for c in run["crs"]], [(f"{self.arm_a}-2", "REJECTED_BY_POLICY")])
        cr = run["crs"][0]["cr_id"]
        lock = self.lock(cr)
        self.assertEqual((lock["reason_code"], lock["experiment_ids"]), ("E_EXPERIMENT_ACTIVE", [exp_id]))
        self.assertEqual(json.loads(json.dumps(self.fake.calls)), [])


if __name__ == "__main__":
    unittest.main()
