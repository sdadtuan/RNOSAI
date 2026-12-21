"""GĐ3 D13 part A: review D10 follow-ups (in memory). run_rollback_pass pages through rollback CRs only, the
per-tenant budget-recommendation job, and the breaker demotion written once while a kill switch never writes one.
No DB, no network, no model, no real Meta call. Postgres side: test_meta_agent_gd3_d13_db.py."""
from __future__ import annotations

import os
import unittest
from datetime import timedelta
from typing import Any
from unittest import mock as umock

from meta_agent_gd3_d7_support import ACT, CLIENT, DAY, TENANT, fresh
from test_meta_agent_gd3_d10_autonomy import L2Base
from test_meta_agent_gd3_d8_rollback import RollbackBase

from ptt_meta import budget_recommend
from ptt_meta.autonomy_promotion import KIND_DEMOTED, ledger_records
from ptt_meta.budget_recommend_job import run_budget_recommendations_per_tenant
from ptt_meta.change_requests import ChangeItem, create_change_request
from ptt_meta.circuit_breakers import open_breaker
from ptt_meta.cr_rollback import _rollback_page, _rollback_pages, run_rollback_pass
from ptt_meta.kill_switches import activate_kill_switch, deactivate_kill_switch
from ptt_meta.recommendations import RecommendationStore, publish_budget_source

TENANT_B = "d7000000-0000-4000-8000-00000000000b"
REC_FLAG = "PTT_META_AGENT_RECOMMENDATIONS_ENABLED"


class TestRollbackPassPages(RollbackBase):
    def closed(self, n: int) -> list[str]:
        out = []
        for i in range(n):
            cr = create_change_request(
                self.repo, tenant_id=TENANT, client_id=CLIENT, submitted_by="c1", source="agent",
                idempotency_key=f"closed-{i}", items=[ChangeItem("adset", f"closed-{i}", 100, 95)],
                action="decrease_budget", account_timezone="Asia/Ho_Chi_Minh", ad_account_id=ACT,
                environ={"PTT_META_AGENT_CR_CORE_ENABLED": "1"},
            ).change_request.id
            row = self.row(cr)
            row["status"] = ("CANCELLED", "FAILED", "EXPIRED", "REJECTED")[i % 4]
            row["created_at"] = DAY - timedelta(days=2) + timedelta(seconds=i)
            out.append(cr)
        return out

    def test_due_rollback_behind_many_closed_crs_runs(self) -> None:
        cr = self.monitoring()
        rb = self.scheduled_rollback(cr)
        self.row(rb)["created_at"] = DAY
        self.closed(9)
        out = run_rollback_pass(self.repo, tenant_id=TENANT, gate=self.gate, fresh_facts=fresh(), environ=self.env,
                                now=self.clock(), limit=2)
        self.assertIn(rb, [r.cr_id for r in out.results])
        self.assertEqual(self.row(rb)["status"], "VERIFIED")

    def test_pages_only_rollback_crs_no_gap_no_duplicate(self) -> None:
        closed = self.closed(5)
        rollbacks = []
        for i, status in enumerate(("SCHEDULED", "FAILED", "DRAFT", "SUCCESS")):
            row = self.row(closed[i])
            row.update({"source": "rollback", "parent_cr_id": closed[-1], "status": status})
            rollbacks.append(closed[i])
        states = ("SCHEDULED", "QUEUED", "EXECUTING", "SUCCESS", "PARTIAL", "DRAFT", "FAILED", "CANCELLED")
        # D14 A4: the FAILED / DRAFT rollback CRs of a parent that is no longer MONITORING are settled for good.
        live = [rollbacks[0], rollbacks[3]]
        for size in (1, 3, 100):
            with self.subTest(size=size):
                pages = _rollback_pages(self.repo, TENANT, states, size)
                flat = [cr for page in pages for cr in page]
                self.assertEqual(flat, live)
                self.assertTrue(all(len(p) <= size for p in pages))
        parent = self.row(closed[-1])
        parent.update({"status": "MONITORING", "meta_response": {"rollback": {"cr_id": rollbacks[1]}}})
        flat = [cr for page in _rollback_pages(self.repo, TENANT, states, 1) for cr in page]
        self.assertEqual(flat, [rollbacks[0], rollbacks[1], rollbacks[3]])
        parent["meta_response"] = {"rollback": {"cr_id": rollbacks[1], "result": "failed"}}
        self.assertEqual([cr for page in _rollback_pages(self.repo, TENANT, states, 2) for cr in page], live)
        with self.repo.unit(TENANT_B) as unit:
            self.assertEqual(_rollback_page(unit, states, None, 100), [])


class TestBudgetJob(unittest.TestCase):
    def setUp(self) -> None:
        patcher = umock.patch.dict(os.environ, {REC_FLAG: "1"})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.stores: dict[str, RecommendationStore] = {}
        self.calls: list[tuple[str, Any]] = []

    def store_for(self, tenant: str) -> RecommendationStore:
        return self.stores.setdefault(tenant, RecommendationStore())

    def fake_publish(self, store: Any, tenant_id: str, *, client_id: Any = None, window_days: int = 7) -> dict:
        self.calls.append((tenant_id, client_id))
        if tenant_id == "broken":
            raise RuntimeError("boom")
        budgets = {TENANT: 90000}
        source = {"external_campaign_id": f"camp-{tenant_id[-1]}", "current_daily_spend_vnd": 1000,
                  "suggested_daily_budget_vnd": 99000, "recommendation_type": "increase", "change_pct": 10,
                  "rationale": "r", "client_id": CLIENT}
        publish_budget_source({"recommendations": [source]}, store, tenant_id=tenant_id,
                              budget_lookup=lambda _c: budgets.get(tenant_id))
        return {"ok": True}

    def run_job(self, tenants: list[str]) -> Any:
        with umock.patch.object(budget_recommend, "publish_budget_recommendations_from_fetch", self.fake_publish):
            return run_budget_recommendations_per_tenant(self.store_for, tenants=tenants)

    def test_each_tenant_once_and_a_failure_does_not_stop_the_others(self) -> None:
        out = self.run_job([TENANT, "broken", TENANT_B])
        self.assertEqual([t for t, _ in self.calls], [TENANT, "broken", TENANT_B])
        self.assertEqual(out.errors, [("broken", "RuntimeError")])
        self.assertEqual(out.published, {TENANT: 1, TENANT_B: 1})
        olds = {t: [r.action["old"] for r in s.list_for(t)] for t, s in self.stores.items() if t != "broken"}
        self.assertEqual(olds, {TENANT: [90000], TENANT_B: [None]})

    def test_rerun_does_not_duplicate(self) -> None:
        self.run_job([TENANT])
        again = self.run_job([TENANT])
        self.assertEqual(again.published, {TENANT: 0})
        self.assertEqual(len(self.stores[TENANT].list_for(TENANT)), 1)

    def test_flag_off_does_nothing(self) -> None:
        os.environ.pop(REC_FLAG, None)
        out = self.run_job([TENANT])
        self.assertEqual((out.skipped, self.calls, self.stores), ("recommendations_disabled", [], {}))

    def test_tenants_or_connect_required(self) -> None:
        with self.assertRaises(ValueError):
            run_budget_recommendations_per_tenant(self.store_for)

    def test_get_path_saves_nothing(self) -> None:
        with umock.patch.dict(os.environ, {"PTT_META_ROAS_ENABLED": "0", "PTT_META_ANOMALY_ENABLED": "0"}):
            out = budget_recommend.fetch_budget_recommendations()
        self.assertEqual(out["recommendations"], [])


class TestDemotionLedger(L2Base):
    def demotions(self) -> list[dict[str, Any]]:
        with self.repo.unit(TENANT) as unit:
            return [r for r in ledger_records(unit, CLIENT, ACT) if r["kind"] == KIND_DEMOTED]

    def test_breaker_demotes_once_over_many_crs(self) -> None:
        for code in ("CB-05", "CB-11"):
            with self.subTest(code=code):
                self.setUp()
                self.promote()
                open_breaker(self.cb, tenant_id=TENANT, code=code, reason="t", scope="ad_account", scope_id=ACT,
                             environ=self.env, now=self.clock())
                for i in range(4):
                    self.agent_cr(oid=f"as-{i}")
                self.assertEqual([(d["level"], d["reason"]) for d in self.demotions()], [("L1", f"breaker:{code}")])

    def test_kill_switch_never_writes_a_demotion(self) -> None:
        self.promote()
        activate_kill_switch(self.ks, tenant_id=TENANT, level="K3", scope_id=ACT, actor="a1", reason="stop",
                             environ=self.env)
        held = self.agent_cr(oid="as-1")
        self.assertNotEqual(self.row(held)["status"], "SCHEDULED")
        self.assertEqual(self.demotions(), [])
        deactivate_kill_switch(self.ks, tenant_id=TENANT, level="K3", scope_id=ACT, actor="a1", reason="ok",
                               environ=self.env)
        again = self.agent_cr(oid="as-2")
        self.assertEqual((self.row(again)["status"], self.row(again)["autonomy_level"]), ("SCHEDULED", "L2"))
        self.assertEqual(self.demotions(), [])


if __name__ == "__main__":
    unittest.main()
