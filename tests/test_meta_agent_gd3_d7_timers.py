"""GĐ3 D7 part A: durable timers on Postgres (PostgresWorkflowAdapter) without a database: argument checks, SQL
contract and the conflict path on a fake cursor; the in-memory semantics they must match. The real-table behaviour
(SKIP LOCKED, RLS, restart) is in test_meta_agent_gd3_d7_db.py."""
from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone
from typing import Any

from ptt_meta.workflow_port import (
    FIND_TIMER_BY_KEY_SQL,
    PENDING_TIMERS_FOR_WORKFLOW_SQL,
    SCHEDULE_TIMER_SQL,
    SET_TIMER_SQL,
    TENANT_DUE_TIMERS_SQL,
    InMemoryWorkflowAdapter,
    InMemoryWorkflowStore,
    PostgresWorkflowAdapter,
    WorkflowError,
    WorkflowNotFound,
    cancel_workflow_timers_in_transaction,
    due_timers_in_transaction,
    schedule_timer_in_transaction,
    set_timer_in_transaction,
)

TENANT = "d7000000-0000-4000-8000-00000000000a"
T0 = datetime(2026, 12, 19, 6, 0, tzinfo=timezone.utc)
TID = "d7000000-0000-4000-8000-0000000000f1"
COLUMNS = ("id", "tenant_id", "workflow_id", "kind", "run_at", "deadline_at", "idempotency_key", "status")


def timer_row(status: str = "pending", timer_id: str = TID) -> tuple[Any, ...]:
    return (timer_id, TENANT, "cr:x", "execute_after", T0, T0, "timer:execute_after:x:1", status)


class FakeCursor:
    """Answers queued per statement: each entry is a list of rows (tuples in COLUMNS order)."""

    def __init__(self, *answers: list[tuple[Any, ...]]) -> None:
        self.answers = list(answers)
        self.executed: list[tuple[str, dict[str, Any]]] = []
        self._rows: list[tuple[Any, ...]] = []
        self.description: Any = None

    def execute(self, sql: str, params: dict[str, Any] | None = None) -> None:
        self.executed.append((sql, dict(params or {})))
        self._rows = self.answers.pop(0) if self.answers else []
        self.description = [(name,) for name in COLUMNS]

    def fetchall(self) -> list[tuple[Any, ...]]:
        rows, self._rows = self._rows, []
        return rows

    def fetchone(self) -> tuple[Any, ...] | None:
        return self._rows.pop(0) if self._rows else None


class TestPostgresTimersWithoutDb(unittest.TestCase):
    def test_every_call_needs_a_tenant_and_never_connects_without_one(self) -> None:
        adapter = PostgresWorkflowAdapter(lambda: self.fail("must not connect"))
        for call in (lambda: adapter.due_timers(), lambda: adapter.fire_timer(TID), lambda: adapter.cancel_timer(TID),
                     lambda: adapter.schedule_timer(workflow_id="cr:x", tenant_id="", kind="k", run_at=T0,
                                                    deadline_at=T0, idempotency_key="k")):
            with self.assertRaises(WorkflowError):
                call()

    def test_schedule_refuses_bad_input_before_any_sql(self) -> None:
        bad = [
            dict(run_at=T0.replace(tzinfo=None), deadline_at=T0),
            dict(run_at=T0, deadline_at=T0.replace(tzinfo=None)),
            dict(run_at=T0, deadline_at=T0 - timedelta(seconds=1)),
        ]
        for kw in bad:
            cur = FakeCursor()
            with self.subTest(kw=kw), self.assertRaises(ValueError):
                schedule_timer_in_transaction(cur, tenant_id=TENANT, workflow_id="cr:x", kind="k",
                                              idempotency_key="k", **kw)
            self.assertEqual(cur.executed, [])
        for kw in (dict(idempotency_key=" "), dict(kind=""), dict(workflow_id="")):
            args = {"workflow_id": "cr:x", "kind": "k", "idempotency_key": "k", **kw}
            with self.subTest(kw=kw), self.assertRaises(WorkflowError):
                schedule_timer_in_transaction(FakeCursor(), tenant_id=TENANT, run_at=T0, deadline_at=T0, **args)

    def test_schedule_stores_utc_and_returns_the_existing_timer_on_conflict(self) -> None:
        cur = FakeCursor([], [timer_row()])
        local = T0.astimezone(timezone(timedelta(hours=7)))
        timer = schedule_timer_in_transaction(cur, tenant_id=TENANT, workflow_id="cr:x", kind="execute_after",
                                              run_at=local, deadline_at=local, idempotency_key="timer:execute_after:x:1")
        self.assertEqual(timer.timer_id, TID)
        self.assertEqual([sql for sql, _ in cur.executed], [SCHEDULE_TIMER_SQL, FIND_TIMER_BY_KEY_SQL])
        self.assertEqual(cur.executed[0][1]["run_at"].utcoffset(), timedelta(0))
        self.assertEqual(cur.executed[0][1]["tenant_id"], TENANT)

    def test_fire_and_cancel_only_change_pending_and_unknown_is_not_found(self) -> None:
        cur = FakeCursor([timer_row("fired")])
        self.assertEqual(set_timer_in_transaction(cur, tenant_id=TENANT, timer_id=TID, status="fired").status, "fired")
        cur = FakeCursor([], [timer_row("cancelled")])  # already cancelled: returned as it is
        self.assertEqual(set_timer_in_transaction(cur, tenant_id=TENANT, timer_id=TID, status="fired").status, "cancelled")
        with self.assertRaises(WorkflowNotFound):
            set_timer_in_transaction(FakeCursor([], []), tenant_id=TENANT, timer_id=TID, status="fired")
        cur = FakeCursor()
        with self.assertRaises(WorkflowNotFound):
            set_timer_in_transaction(cur, tenant_id=TENANT, timer_id="not-a-uuid", status="fired")
        self.assertEqual(cur.executed, [])
        with self.assertRaises(ValueError):
            set_timer_in_transaction(FakeCursor(), tenant_id=TENANT, timer_id=TID, status="pending")

    def test_due_and_cancel_all_filter_the_tenant(self) -> None:
        cur = FakeCursor([timer_row()])
        due = due_timers_in_transaction(cur, tenant_id=TENANT, limit=5, now=T0)
        self.assertEqual([t.timer_id for t in due], [TID])
        self.assertEqual(cur.executed[0][1], {"tenant_id": TENANT, "limit": 5, "now": T0})
        with self.assertRaises(ValueError):
            due_timers_in_transaction(FakeCursor(), tenant_id=TENANT, now=T0.replace(tzinfo=None))
        cur = FakeCursor([timer_row()], [timer_row("cancelled")])
        self.assertEqual([t.status for t in cancel_workflow_timers_in_transaction(cur, tenant_id=TENANT, workflow_id="cr:x")],
                         ["cancelled"])

    def test_sql_contract(self) -> None:
        for sql in (TENANT_DUE_TIMERS_SQL, SET_TIMER_SQL, FIND_TIMER_BY_KEY_SQL, PENDING_TIMERS_FOR_WORKFLOW_SQL):
            self.assertIn("tenant_id = %(tenant_id)s", sql)
        self.assertIn("FOR UPDATE SKIP LOCKED", TENANT_DUE_TIMERS_SQL)
        self.assertIn("ORDER BY run_at, id", TENANT_DUE_TIMERS_SQL)
        self.assertIn("run_at <= COALESCE(%(now)s::timestamptz, NOW())", TENANT_DUE_TIMERS_SQL)
        self.assertIn("status = 'pending'", SET_TIMER_SQL)
        self.assertIn("ON CONFLICT (tenant_id, idempotency_key) DO NOTHING", SCHEDULE_TIMER_SQL)


class TestInMemorySemanticsKept(unittest.TestCase):
    def test_same_rules_as_postgres(self) -> None:
        now = {"t": T0}
        port = InMemoryWorkflowAdapter(InMemoryWorkflowStore(), clock=lambda: now["t"])
        a = port.schedule_timer(workflow_id="cr:a", tenant_id=TENANT, kind="k", run_at=T0 + timedelta(minutes=2),
                                deadline_at=T0 + timedelta(minutes=2), idempotency_key="a")
        b = port.schedule_timer(workflow_id="cr:b", tenant_id=TENANT, kind="k", run_at=T0 + timedelta(minutes=1),
                                deadline_at=T0 + timedelta(hours=1), idempotency_key="b")
        self.assertEqual(port.schedule_timer(workflow_id="cr:a", tenant_id=TENANT, kind="other", run_at=T0,
                                             deadline_at=T0, idempotency_key="a"), a)
        with self.assertRaises(ValueError):
            port.schedule_timer(workflow_id="cr:c", tenant_id=TENANT, kind="k", run_at=T0.replace(tzinfo=None),
                                deadline_at=T0, idempotency_key="c")
        self.assertEqual(port.due_timers(), [])
        now["t"] = T0 + timedelta(minutes=5)
        self.assertEqual([t.timer_id for t in port.due_timers()], [b.timer_id, a.timer_id])
        self.assertEqual(port.fire_timer(b.timer_id).status, "fired")
        self.assertEqual(port.cancel_timer(b.timer_id).status, "fired")
        self.assertEqual([t.timer_id for t in port.due_timers()], [a.timer_id])


if __name__ == "__main__":
    unittest.main()
