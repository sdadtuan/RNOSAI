"""GĐ3 D8 part A, follow-ups of the D7 review: the approve stage always builds its policy inputs on the server (Q4),
budget recommendations no longer store spend as the old value (Q2), timers only for a CR of the same tenant and the
atomic claim of due timers (in memory and fake cursors; no DB, no network, no model)."""
from __future__ import annotations

import os
import unittest
from datetime import datetime, timedelta, timezone
from typing import Any
from unittest import mock as umock

from ptt_meta import meta_policy
from ptt_meta.change_requests import ChangeItem
from ptt_meta.cr_approvals import approve_change_request
from ptt_meta.executor import schedule_timer_in_unit
from ptt_meta.pg_rows import budget_value, load_snapshot_daily_budget
from ptt_meta.recommendations import RecommendationStore, build_budget_recommendation, publish_budget_source
from ptt_meta.workflow_port import (
    CR_OF_TENANT_SQL,
    SCHEDULE_TIMER_SQL,
    SET_TIMER_SQL,
    TENANT_DUE_TIMERS_SQL,
    WorkflowNotFound,
    claim_due_timers_in_transaction,
    schedule_timer_in_transaction,
    timer_workflow_cr,
)
from tests.meta_agent_gd3_d7_support import D6_ENV, DAY, OTHER, TENANT, D7Base, fresh

CLIENT = "00000000-0000-4000-8000-0000000000c1"
CR = "d8000000-0000-4000-8000-0000000000c1"
TID = "d8000000-0000-4000-8000-0000000000f1"
T0 = datetime(2026, 12, 19, 6, 0, tzinfo=timezone.utc)
DEC = {"code": "budget_decrease", "pct": 5, "currency": "VND", "object_id": "as-1"}
COLUMNS = ("id", "tenant_id", "workflow_id", "kind", "run_at", "deadline_at", "idempotency_key", "status")


class FakeCursor:
    def __init__(self, *answers: list[tuple[Any, ...]]) -> None:
        self.answers = list(answers)
        self.executed: list[tuple[str, Any]] = []
        self._rows: list[tuple[Any, ...]] = []
        self.description: Any = [(name,) for name in COLUMNS]

    def execute(self, sql: str, params: Any = None) -> None:
        self.executed.append((sql, params))
        self._rows = self.answers.pop(0) if self.answers else []

    def fetchall(self) -> list[tuple[Any, ...]]:
        rows, self._rows = self._rows, []
        return rows

    def fetchone(self) -> tuple[Any, ...] | None:
        return self._rows.pop(0) if self._rows else None


def timer_row(status: str = "pending") -> tuple[Any, ...]:
    return (TID, TENANT, f"cr:{CR}", "execute_after", T0, T0, "timer:execute_after:x:1", status)


class TestApproveAlwaysUsesTheServerAction(D7Base):
    def test_d7_flag_off_increase_cr_with_a_decrease_action_is_checked_as_an_increase(self) -> None:
        cr = self.create([ChangeItem("adset", "as-1", 100, 120)], action="increase_budget")
        self.walk(cr, "POLICY_CHECK", "PENDING_APPROVAL")
        seen: list[dict[str, Any]] = []
        real = meta_policy.evaluate_policy

        def spy(action: Any, *args: Any, **kw: Any) -> Any:
            seen.append(dict(action))
            return real(action, *args, **kw)

        with umock.patch.object(meta_policy, "evaluate_policy", spy):
            out = approve_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="m1", action=DEC,
                                         context=fresh(), params={"forged": True}, environ=D6_ENV, now=DAY)
        self.assertNotIn("PTT_META_AGENT_EXECUTOR_ENABLED", D6_ENV)
        self.assertEqual((seen[0]["code"], seen[0]["pct"]), ("budget_increase", 20.0))
        self.assertEqual(out.context_audit["caller_action_ignored"], DEC)
        self.assertEqual(out.context_audit["server_action"]["code"], "budget_increase")
        self.assertTrue(out.context_audit["caller_params_ignored"])


def _source(**kw: Any) -> dict[str, Any]:
    base = {"client_id": CLIENT, "external_campaign_id": "camp-1", "recommendation_type": "decrease_budget",
            "current_daily_spend_vnd": 100000, "suggested_daily_budget_vnd": 85000, "change_pct": -15,
            "rationale": "CPL cao", "date_from": "2026-12-01", "date_to": "2026-12-14"}
    base.update(kw)
    return base


class TestBudgetRecommendationOldValue(unittest.TestCase):
    def test_spend_is_never_the_old_value(self) -> None:
        row = build_budget_recommendation(_source(), tenant_id=TENANT, ad_account_id="act_1", now=T0)
        self.assertIsNone(row.action["old"])
        self.assertEqual(row.action["new"], 85000)
        self.assertEqual(row.evidence["numbers"]["current_daily_spend_vnd"], 100000)

    def test_old_value_is_the_stored_budget(self) -> None:
        row = build_budget_recommendation(_source(), tenant_id=TENANT, ad_account_id="act_1", now=T0,
                                          current_daily_budget="120000")
        self.assertEqual(row.action, {"old": 120000, "new": 85000, "children": []})
        plain = build_budget_recommendation(_source(), tenant_id=TENANT, ad_account_id="act_1", now=T0)
        self.assertEqual(row.data_fingerprint, plain.data_fingerprint)  # the evidence did not change
        self.assertNotEqual(row.idempotency_key, plain.idempotency_key)  # the key hashes the action

    def test_budget_value_accepts_positive_whole_numbers_only(self) -> None:
        for raw, want in ((120000, 120000), ("5000", 5000), (" 7 ", 7), (None, None), (0, None), ("-5", None),
                          ("12.5", None), (12.5, None), ("abc", None), (True, None), ("", None)):
            with self.subTest(raw=raw):
                self.assertEqual(budget_value(raw), want)

    def test_publish_reads_the_budget_through_the_lookup(self) -> None:
        asked: list[str] = []

        def lookup(campaign: str) -> Any:
            asked.append(campaign)
            return 150000

        store = RecommendationStore()
        with umock.patch.dict(os.environ, {"PTT_META_AGENT_RECOMMENDATIONS_ENABLED": "1"}):
            publish_budget_source({"recommendations": [_source()]}, store, tenant_id=TENANT, budget_lookup=lookup)
            publish_budget_source({"recommendations": [_source(external_campaign_id="camp-2")]}, store, tenant_id=TENANT)
        rows = sorted(store.list_for(TENANT), key=lambda r: r.object_id)
        self.assertEqual(asked, ["camp-1"])
        self.assertEqual([(r.object_id, r.action["old"]) for r in rows], [("camp-1", 150000), ("camp-2", None)])

    def test_snapshot_lookup_filters_the_tenant(self) -> None:
        cur = FakeCursor([("90000",)])
        conn = umock.MagicMock()
        conn.cursor.return_value.__enter__.return_value = cur
        self.assertEqual(load_snapshot_daily_budget(conn, TENANT, "camp-1"), 90000)
        sql, args = cur.executed[0]
        self.assertIn("tenant_id = %s::uuid", sql)
        self.assertIn("ORDER BY captured_at DESC", sql)
        self.assertEqual(args, (TENANT, "camp-1"))
        empty = FakeCursor([])
        conn.cursor.return_value.__enter__.return_value = empty
        self.assertIsNone(load_snapshot_daily_budget(conn, TENANT, "camp-x"))


class TestTimerTenant(D7Base):
    def test_workflow_cr_id(self) -> None:
        self.assertEqual(timer_workflow_cr(f"cr:{CR.upper()}"), CR)
        for other in ("cr:x", "w1", f"cr:{CR}:1", "", None):
            self.assertIsNone(timer_workflow_cr(other))  # type: ignore[arg-type]

    def test_cr_of_another_tenant_gets_no_timer_on_postgres(self) -> None:
        cur = FakeCursor([(None, None, False)])
        with self.assertRaises(WorkflowNotFound):
            schedule_timer_in_transaction(cur, tenant_id=OTHER, workflow_id=f"cr:{CR}", kind="execute_after",
                                          run_at=T0, deadline_at=T0, idempotency_key="k")
        self.assertEqual([sql for sql, _ in cur.executed], [CR_OF_TENANT_SQL])
        self.assertEqual(cur.executed[0][1], {"tenant_id": OTHER, "cr_id": CR})
        self.assertIn("app.meta_tenant_rls", CR_OF_TENANT_SQL)
        self.assertIn("tenant_id = %(tenant_id)s AND id = %(cr_id)s::uuid", CR_OF_TENANT_SQL)

    def test_cr_of_the_same_tenant_is_scheduled(self) -> None:
        cur = FakeCursor([(None, None, True)], [timer_row()])
        timer = schedule_timer_in_transaction(cur, tenant_id=TENANT, workflow_id=f"cr:{CR}", kind="execute_after",
                                              run_at=T0, deadline_at=T0, idempotency_key="k")
        self.assertEqual(timer.timer_id, TID)
        self.assertEqual([sql for sql, _ in cur.executed], [CR_OF_TENANT_SQL, SCHEDULE_TIMER_SQL])

    def test_other_workflow_ids_keep_the_d0_contract(self) -> None:
        cur = FakeCursor([timer_row()])
        schedule_timer_in_transaction(cur, tenant_id=TENANT, workflow_id="w1", kind="sla", run_at=T0, deadline_at=T0,
                                      idempotency_key="k")
        self.assertEqual([sql for sql, _ in cur.executed], [SCHEDULE_TIMER_SQL])

    def test_in_memory_unit_refuses_a_cr_of_another_tenant(self) -> None:
        cr = self.create([ChangeItem("adset", "as-1", 100, 95)])
        with self.repo.unit(OTHER) as unit, self.assertRaises(WorkflowNotFound):
            schedule_timer_in_unit(unit, cr_id=cr, kind="execute_after", run_at=DAY, mark="1")
        with self.repo.unit(TENANT) as unit:
            timer = schedule_timer_in_unit(unit, cr_id=cr, kind="execute_after", run_at=DAY, mark="1")
        self.assertEqual((timer.tenant_id, timer.workflow_id), (TENANT, f"cr:{cr}"))
        self.assertEqual([t.tenant_id for t in self.store.workflow.timers.values()], [TENANT])


class TestAtomicClaim(unittest.TestCase):
    def test_claim_marks_fired_in_the_same_transaction(self) -> None:
        cur = FakeCursor([timer_row()], [timer_row("fired")])
        fired = claim_due_timers_in_transaction(cur, tenant_id=TENANT, limit=5, now=T0 + timedelta(minutes=1))
        self.assertEqual([(t.timer_id, t.status) for t in fired], [(TID, "fired")])
        self.assertEqual([sql for sql, _ in cur.executed], [TENANT_DUE_TIMERS_SQL, SET_TIMER_SQL])
        self.assertIn("FOR UPDATE SKIP LOCKED", TENANT_DUE_TIMERS_SQL)


if __name__ == "__main__":
    unittest.main()
