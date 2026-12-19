"""GĐ3 D7 part B: the executor in memory (InMemoryChangeRequestStore, WriteQuotaGate + MetaWriteMock, FakeClock).
No DB, no network, no model, no real Meta call."""
from __future__ import annotations

import json
import os
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest import mock as umock

from ptt_meta import meta_policy
from ptt_meta.change_requests import ChangeItem, ChangeRequestError, transition_change_request
from ptt_meta.cr_approvals import _counted, _MemOps, approve_change_request, edit_and_approve_change_request
from ptt_meta.cr_server_inputs import ExecutorDisabled
from ptt_meta.executor import (
    E_CONFLICT,
    E_DEAD_LETTER,
    E_PRECONDITION_MISSING,
    REQUIRED_FLAGS,
    TIMER_APPROVAL_SLA,
    TIMER_EDIT_GAP_RETRY,
    TIMER_EXECUTE_AFTER,
    TIMER_ON_HOLD_EXPIRY,
    cancel_scheduled_change_request,
    execute_change_request,
    meta_call_key,
    resume_held_crs_live,
    run_executor_pass,
    schedule_approval_sla_timer,
)
from ptt_meta.meta_policy import simulate_policy
from ptt_meta.meta_write_mock import MetaWriteResult
from ptt_meta.write_gateway import WriteQuotaGate
from tests.meta_agent_gd3_d7_support import (
    ACT,
    CLIENT,
    DAY,
    HCM,
    LA,
    OTHER,
    TENANT,
    D7Base,
    fresh,
    pilot,
)

K0 = "PTT_META_AGENT_KILL_K0"
SNAPSHOT = Path(__file__).parent / "fixtures" / "gd3_d4_policy_snapshot_d3.json"
NIGHT = datetime(2026, 12, 18, 20, 0, tzinfo=timezone.utc)  # 03:00 in Ho Chi Minh, 12:00 in Los Angeles
BEFORE_SIX = datetime(2026, 12, 18, 22, 59, tzinfo=timezone.utc)  # 05:59 in Ho Chi Minh
SIX = datetime(2026, 12, 18, 23, 0, tzinfo=timezone.utc)  # 06:00 in Ho Chi Minh


class Base(D7Base):
    def run_cr(self, cr: str, *, facts: Any = None, now: datetime | None = None, gate: Any = None, **kw: Any):
        return execute_change_request(self.repo, tenant_id=TENANT, cr_id=cr, gate=gate or self.gate,
                                      fresh_facts=fresh() if facts is None else facts, environ=self.env,
                                      now=now or self.clock(), **kw)

    def budget_cr(self, old: int = 100, new: int = 95, oid: str = "as-1", **kw: Any) -> str:
        self.mock.seed(oid, ACT, daily_budget=old)
        return self.scheduled([ChangeItem("adset", oid, old, new)], **kw)


class TestFlags(Base):
    def test_every_required_flag(self) -> None:
        cr = self.budget_cr()
        for name in REQUIRED_FLAGS:
            env = {k: v for k, v in self.env.items() if k != name}
            with self.subTest(missing=name):
                with self.assertRaises(ExecutorDisabled) as caught:
                    execute_change_request(self.repo, tenant_id=TENANT, cr_id=cr, gate=self.gate, environ=env, now=DAY)
                self.assertEqual(caught.exception.missing, (name,))
                with self.assertRaises(ExecutorDisabled):
                    run_executor_pass(self.repo, tenant_id=TENANT, gate=self.gate, environ=env, now=DAY)
        self.assertEqual((self.row(cr)["status"], self.mock.calls, self.store.evaluations), ("SCHEDULED", [], []))

    def test_policy_live_off_means_no_blind_execution(self) -> None:
        cr = self.budget_cr()
        env = {k: v for k, v in self.env.items() if k != "PTT_META_AGENT_POLICY_LIVE_ENABLED"}
        with self.assertRaises(ExecutorDisabled):
            execute_change_request(self.repo, tenant_id=TENANT, cr_id=cr, gate=self.gate, environ=env, now=DAY)
        self.assertEqual(self.mock.calls, [])

    def test_a_gate_with_a_transport_is_refused(self) -> None:
        cr = self.budget_cr()
        gate = WriteQuotaGate(transport=lambda req: None, mock=self.mock, clock=self.clock, environ=self.env)
        with self.assertRaises(ChangeRequestError) as caught:
            self.run_cr(cr, gate=gate)
        self.assertEqual(caught.exception.code, "write_transport_not_allowed")
        self.assertEqual(self.row(cr)["status"], "SCHEDULED")

    def test_d3_snapshot_unchanged_with_only_the_d7_flag(self) -> None:
        cases = json.loads(SNAPSHOT.read_text(encoding="utf-8"))
        with umock.patch.dict(os.environ, {"PTT_META_AGENT_EXECUTOR_ENABLED": "1"}):
            for case in cases:
                got = simulate_policy(dict(case["action"]), dict(case["context"]))
                self.assertEqual(json.dumps(got, ensure_ascii=False, sort_keys=True),
                                 json.dumps(case["result"], ensure_ascii=False, sort_keys=True))


class TestFields(Base):
    """T3.3 / FR-8.5: one CR per field reaches SUCCESS and the mock holds the new value."""

    def check(self, cr: str, oid: str, field: str, value: Any) -> None:
        out = self.run_cr(cr)
        self.assertEqual((out.status, out.states), ("SUCCESS", ("QUEUED", "EXECUTING", "SUCCESS")), out)
        self.assertEqual(self.mock.objects[oid][field], value)
        self.assertEqual([i["status"] for i in self.items(cr)], ["applied"])
        self.assertEqual(self.row(cr)["executed_at"], DAY)
        self.assertEqual(out.items[0].meta_call_key, meta_call_key(cr, oid, field, 1))
        self.assertTrue(self.locks(cr))  # SUCCESS keeps the object lock (D2)

    def test_daily_budget(self) -> None:
        self.check(self.budget_cr(100, 95), "as-1", "daily_budget", 95)

    def test_lifetime_budget(self) -> None:
        # No change_type for lifetime_budget yet: the row is stored as by SQL with action lifetime_budget.
        self.mock.seed("as-2", ACT, lifetime_budget=9_000_000)
        cr = self.scheduled([ChangeItem("adset", "as-2", 9_000_000, 8_000_000)], action="set_daily_budget")
        self.row(cr)["action"] = "lifetime_budget"
        self.check(cr, "as-2", "lifetime_budget", 8_000_000)

    def test_status_paused_and_active(self) -> None:
        self.mock.seed("as-3", ACT, status="ACTIVE")
        self.check(self.scheduled([ChangeItem("adset", "as-3", "active", "pause")], action="pause_adset", key="p",
                                  precondition="active"), "as-3", "status", "PAUSED")
        self.mock.seed("ad-4", ACT, status="PAUSED")
        self.check(self.scheduled([ChangeItem("ad", "ad-4", "PAUSED", "ACTIVE")], action="resume", key="r"),
                   "ad-4", "status", "ACTIVE")

    def test_name_and_url_tags(self) -> None:
        self.mock.seed("cmp-5", ACT, name="Old")
        self.check(self.scheduled([ChangeItem("campaign", "cmp-5", "Old", "New")], action="rename", key="n"),
                   "cmp-5", "name", "New")
        self.mock.seed("ad-6", ACT, url_tags="")
        cr = self.scheduled([ChangeItem("ad", "ad-6", "", "utm_source=fb")], action="rename", key="u")
        self.row(cr)["action"] = "url_tags"
        self.check(cr, "ad-6", "url_tags", "utm_source=fb")


class TestPreExecute(Base):
    def test_blackout_boundary(self) -> None:
        cr = self.budget_cr()
        held = self.run_cr(cr, now=BEFORE_SIX)
        self.assertEqual((held.status, held.states), ("ON_HOLD", ("QUEUED", "ON_HOLD")))
        self.assertIn("E_BLACKOUT", self.row(cr)["meta_response"]["execution"]["hold"]["reason_codes"])
        self.assertEqual(self.mock.calls, [])
        timers = {t.kind: t for t in self.store.workflow.timers.values()}
        self.assertEqual(timers["blackout_end"].run_at, SIX)
        self.assertEqual(timers[TIMER_ON_HOLD_EXPIRY].run_at, BEFORE_SIX + timedelta(hours=24))
        self.assertEqual(self.store.evaluations[-1]["stage"], "pre_execute")
        resumed = resume_held_crs_live(self.repo, tenant_id=TENANT, gate=self.gate, fresh_facts=fresh(), environ=self.env,
                                       now=SIX)
        self.assertEqual([r.status for r in resumed], ["SCHEDULED"])
        self.assertEqual(self.run_cr(cr, now=SIX).status, "SUCCESS")

    def test_forged_local_time_and_two_timezones(self) -> None:
        hcm = self.budget_cr(oid="as-h", key="h")
        la = self.budget_cr(oid="as-l", key="l", tz=LA)
        self.assertEqual(self.run_cr(hcm, now=NIGHT, facts=fresh(local_time="12:00", account_timezone=LA)).status, "ON_HOLD")
        self.assertEqual(self.run_cr(la, now=NIGHT).status, "SUCCESS")

    def test_server_builds_the_action_at_pre_execute(self) -> None:
        cr = self.budget_cr(100, 120, action="increase_budget")
        with umock.patch.object(meta_policy, "evaluate_policy", wraps=meta_policy.evaluate_policy) as spy:
            self.run_cr(cr, facts=fresh(object_id="other", source="human", write_gate=None))
        action, ctx = spy.call_args[0][0], spy.call_args[0][1]
        self.assertEqual((action["code"], action["pct"]), ("budget_increase", 20.0))
        self.assertEqual((spy.call_args[1]["stage"], ctx["object_id"], ctx["source"]), ("pre_execute", "as-1", "agent"))
        self.assertIs(ctx["write_gate"], self.gate)

    def test_stale_data_kill_switch_and_breaker_hold(self) -> None:
        cases = [
            ("stale", {}, fresh(data_age_minutes=None)),
            ("k0", {K0: "1"}, fresh()),
            ("breaker", {"PTT_META_AGENT_BREAKERS_ENABLED": "1"}, fresh()),
            ("kill", {"PTT_META_AGENT_KILL_SWITCH_ENABLED": "1"}, fresh()),
        ]
        for name, extra, facts in cases:
            with self.subTest(case=name):
                self.env.update(extra)
                cr = self.budget_cr(oid=f"as-{name}", key=name)
                out = self.run_cr(cr, facts=facts)
                self.assertEqual(out.status, "ON_HOLD", out)
                for key in extra:
                    self.env.pop(key)
        self.assertEqual(self.mock.calls, [])

    def test_rollback_is_exempt_from_the_blackout(self) -> None:
        cr = self.budget_cr(source="rollback")
        self.assertEqual(self.run_cr(cr, now=NIGHT).status, "SUCCESS")


class TestPilotGate(Base):
    def test_blocked_by_default_and_by_lists(self) -> None:
        cases = [({}, "pilot_mode_disabled"),
                 ({"PTT_META_CAMPAIGN_WRITE_PILOT": "1", "PTT_META_CAMPAIGN_WRITE_PILOT_CLIENTS": OTHER}, "client_not_in_pilot"),
                 ({"PTT_META_CAMPAIGN_WRITE_PILOT": "1", "PTT_META_CAMPAIGN_WRITE_PILOT_CAMPAIGNS": "cmp-x"},
                  "campaign_not_in_pilot")]
        for n, (values, reason) in enumerate(cases):
            with self.subTest(reason=reason), pilot(**values):
                cr = self.budget_cr(oid=f"as-{n}", key=f"k{n}")
                out = self.run_cr(cr)
                self.assertEqual((out.status, out.reason), ("ON_HOLD", reason))
                self.assertEqual(self.row(cr)["meta_response"]["execution"]["hold"]["pilot"], reason)
        self.assertEqual(self.mock.calls, [])

    def test_allowed_in_the_pilot_lists(self) -> None:
        with pilot(PTT_META_CAMPAIGN_WRITE_PILOT="1", PTT_META_CAMPAIGN_WRITE_PILOT_CLIENTS=CLIENT,
                   PTT_META_CAMPAIGN_WRITE_PILOT_CAMPAIGNS="as-1"):
            self.assertEqual(self.run_cr(self.budget_cr()).status, "SUCCESS")


class TestPrecondition(Base):
    def test_conflict_goes_back_to_draft_without_writing(self) -> None:
        cr = self.budget_cr(100, 95)
        self.mock.objects["as-1"]["daily_budget"] = 150  # edited by hand on Meta
        out = self.run_cr(cr)
        self.assertEqual((out.status, out.reason, out.states), ("DRAFT", E_CONFLICT, ("QUEUED", "EXECUTING", "DRAFT")))
        self.assertEqual(self.mock.calls, [])
        self.assertTrue(self.locks(cr))  # DRAFT keeps the lock
        self.assertEqual(self.row(cr)["meta_response"]["execution"]["items"]["as-1"]["current"], 150)

    def test_precondition_wins_over_old_value(self) -> None:
        cr = self.budget_cr(100, 95, precondition={"daily_budget": 100})
        self.assertEqual(self.run_cr(cr).status, "SUCCESS")
        cr2 = self.budget_cr(200, 190, oid="as-2", key="k2", precondition=201)
        self.assertEqual(self.run_cr(cr2).status, "DRAFT")

    def test_mock_also_checks_the_expected_value(self) -> None:
        cr = self.budget_cr(100, 95)
        real = self.mock.write

        def raced(req: Any) -> Any:
            self.mock.objects["as-1"]["daily_budget"] = 140  # changed between our read and the call
            return real(req)

        with umock.patch.object(self.mock, "write", raced):
            out = self.run_cr(cr)
        self.assertEqual((out.status, out.reason), ("DRAFT", E_CONFLICT))
        self.assertEqual(self.mock.objects["as-1"]["daily_budget"], 140)

    def test_agent_cr_without_any_expected_value_fails_closed(self) -> None:
        self.mock.seed("as-1", ACT, daily_budget=100)
        cr = self.scheduled([ChangeItem("adset", "as-1", None, 95)])
        out = self.run_cr(cr)
        self.assertEqual((out.status, out.reason), ("DRAFT", E_PRECONDITION_MISSING))
        self.assertEqual(self.mock.calls, [])


class TestEditGapAndRetry(Base):
    def test_second_edit_inside_30_seconds_waits(self) -> None:
        cr = self.budget_cr()
        self.gate.edit_stamps[(TENANT, "as-1")] = self.clock()
        out = self.run_cr(cr)
        self.assertEqual((out.status, out.outcome, out.retry_at), ("QUEUED", "waiting", DAY + timedelta(seconds=30)))
        timer = next(t for t in self.store.workflow.timers.values() if t.kind == TIMER_EDIT_GAP_RETRY)
        self.assertEqual(timer.idempotency_key, f"timer:{TIMER_EDIT_GAP_RETRY}:{cr}:{out.retry_at.isoformat()}")
        self.assertEqual(self.mock.calls, [])
        self.clock.advance(seconds=30)
        self.assertEqual(self.run_cr(cr).status, "SUCCESS")

    def test_meta_limit_waits_then_dead_letters(self) -> None:
        gate = self.new_gate(max_attempts=2)
        cr = self.budget_cr()
        self.mock.inject_fault("613/4841018", times=5)
        first = self.run_cr(cr, gate=gate)
        self.assertEqual((first.status, first.outcome), ("EXECUTING", "waiting"))
        self.clock.advance(seconds=31)
        second = self.run_cr(cr, gate=gate)
        self.assertEqual((second.status, second.reason), ("FAILED", E_DEAD_LETTER))
        self.assertEqual(self.locks(cr), [])


class TestSagaAndOutcomes(Base):
    def three(self) -> str:
        for oid in ("as-1", "as-2", "as-3"):
            self.mock.seed(oid, ACT, daily_budget=100)
        return self.scheduled([ChangeItem("adset", oid, 100, 90) for oid in ("as-1", "as-2", "as-3")])

    def test_kill_switch_between_steps_gives_partial(self) -> None:
        cr = self.three()
        real = self.mock.write

        def engage_after(req: Any) -> Any:
            result = real(req)
            self.env[K0] = "1"
            return result

        with umock.patch.object(self.mock, "write", engage_after):
            out = self.run_cr(cr)
        self.assertEqual((out.status, out.reason), ("PARTIAL", "E_KILL_SWITCH"))
        self.assertEqual([i.status for i in out.items], ["applied", "skipped", "skipped"])
        self.assertEqual([i["status"] for i in self.items(cr)], ["applied", "skipped", "skipped"])
        self.assertEqual(len(self.mock.calls), 1)
        self.assertEqual([self.mock.objects[o]["daily_budget"] for o in ("as-1", "as-2", "as-3")], [90, 100, 100])
        self.assertTrue(self.locks(cr))

    def test_refused_before_anything_was_sent_fails(self) -> None:
        cr = self.budget_cr()
        real = self.gate.write

        def engage(req: Any, **kw: Any) -> Any:
            self.env[K0] = "1"
            return real(req, **kw)

        with umock.patch.object(self.gate, "write", engage):
            out = self.run_cr(cr)
        self.assertEqual((out.status, out.reason), ("FAILED", "E_KILL_SWITCH"))
        self.assertEqual((self.mock.calls, self.locks(cr)), ([], []))

    def test_definite_errors_fail_and_release_locks(self) -> None:
        def validation(req: Any) -> MetaWriteResult:
            return MetaWriteResult(False, "E_META", False, code=100)

        cases = [("E_META_VALIDATION", lambda: umock.patch.object(self.mock, "write", validation)),
                 ("E_AUTH", lambda: umock.patch.object(self.mock, "_faults", [])),
                 ("E_INVALID", lambda: umock.patch.object(self.mock, "_faults", []))]
        for n, (code, ctx) in enumerate(cases):
            with self.subTest(code=code):
                oid = f"as-e{n}"
                cr = self.budget_cr(100, -5 if code == "E_INVALID" else 95, oid=oid, key=f"e{n}")
                with ctx():
                    if code == "E_AUTH":
                        self.mock.inject_fault("E_AUTH", object_id=oid)
                    out = self.run_cr(cr)
                self.assertEqual((out.status, out.reason), ("FAILED", code))
                self.assertEqual(self.row(cr)["execution_error"], code)
                self.assertEqual([i["status"] for i in self.items(cr)], ["failed"])
                self.assertEqual(self.locks(cr), [])
        cr = self.scheduled([ChangeItem("adset", "missing", 1, 2)], key="nf")
        self.assertEqual(self.run_cr(cr).reason, "E_NOT_FOUND")

    def test_timeout_is_partial_with_verify_and_no_retry(self) -> None:
        for applied in (True, False):
            with self.subTest(applied=applied):
                oid = f"as-t{int(applied)}"
                cr = self.budget_cr(oid=oid, key=f"t{int(applied)}")
                self.mock.inject_fault("timeout", object_id=oid, applied=applied)
                calls = len(self.mock.calls)
                out = self.run_cr(cr)
                self.assertEqual((out.status, out.verify_required, out.items[0].status), ("PARTIAL", True, "unknown"))
                self.assertTrue(self.row(cr)["meta_response"]["execution"]["verify_required"])
                self.assertEqual(self.run_cr(cr).outcome, "replayed")
                self.assertEqual(len(self.mock.calls), calls + 1)


class TestIdempotency(Base):
    def test_finished_cr_replays_without_sending(self) -> None:
        cr = self.budget_cr()
        self.run_cr(cr)
        again = self.run_cr(cr)
        self.assertEqual((again.status, again.outcome, again.replayed), ("SUCCESS", "replayed", True))
        self.assertEqual(len(self.mock.calls), 1)

    def test_worker_dies_after_the_call_and_the_next_one_replays(self) -> None:
        cr = self.budget_cr()
        real = self.mock.write

        def die(req: Any) -> Any:
            real(req)
            raise RuntimeError("worker died after the Meta call")

        with umock.patch.object(self.mock, "write", die), self.assertRaises(RuntimeError):
            self.run_cr(cr, worker_id="A")
        self.assertEqual(self.row(cr)["status"], "EXECUTING")
        self.assertEqual(self.row(cr)["meta_response"]["execution"]["items"]["as-1"]["state"], "dispatching")
        busy = self.run_cr(cr, worker_id="B", gate=self.new_gate())
        self.assertEqual((busy.outcome, len(self.mock.calls)), ("busy", 1))
        self.clock.advance(minutes=6)
        out = self.run_cr(cr, worker_id="B", gate=self.new_gate())
        self.assertEqual(out.status, "SUCCESS")
        self.assertTrue(out.items[0].replayed)
        self.assertEqual(len(self.applied_writes()), 1)
        self.assertEqual(self.mock.calls[1][1].meta_call_key, self.mock.calls[0][1].meta_call_key)


class TestMetaResponseMerge(Base):
    def test_edits_and_halt_survive_execution_and_voided_signatures_stay_voided(self) -> None:
        self.store.role_assignments.append((TENANT, "m2", "media_buyer"))
        self.mock.seed("as-1", ACT, daily_budget=100)
        cr = self.create([ChangeItem("adset", "as-1", 100, 95)], risk_level="R3")
        self.walk(cr, "POLICY_CHECK", "PENDING_APPROVAL")
        common = dict(tenant_id=TENANT, cr_id=cr, context=fresh(), environ=self.env, now=DAY, stores={"write_gate": self.gate})
        approve_change_request(self.repo, actor_id="m1", action={}, **common)
        edit_and_approve_change_request(self.repo, actor_id="p1", edits={"new_value": 90}, action={}, **common)
        out = approve_change_request(self.repo, actor_id="m2", action={}, **common)
        self.assertEqual(out.states[-1], "SCHEDULED")
        self.row(cr)["meta_response"]["kill_switch_halt"] = {"level": "K2", "kept": True}
        before = dict(self.row(cr)["meta_response"])
        self.assertEqual(self.run_cr(cr).status, "SUCCESS")
        meta = self.row(cr)["meta_response"]
        self.assertEqual(meta["cr_edits"], before["cr_edits"])
        self.assertEqual(meta["kill_switch_halt"], {"level": "K2", "kept": True})
        self.assertEqual(self.mock.objects["as-1"]["daily_budget"], 90)
        with self.repo.unit(TENANT) as unit:
            counted = _counted(self.row(cr), _MemOps(unit).approvals(cr))
        self.assertEqual(sorted(s.approver_id for s in counted), ["m2", "p1"])


class TestCancelHoldAndPass(Base):
    def test_cancel_before_execution(self) -> None:
        crs = {}
        crs["SCHEDULED"] = self.budget_cr(oid="as-s", key="s")
        crs["QUEUED"] = self.budget_cr(oid="as-q", key="q")
        self.walk(crs["QUEUED"], "QUEUED")
        crs["ON_HOLD"] = self.budget_cr(oid="as-h", key="h")
        self.run_cr(crs["ON_HOLD"], now=NIGHT)
        self.assertTrue([t for t in self.store.workflow.timers.values() if t.status == "pending"])
        for state, cr in crs.items():
            with self.subTest(state=state):
                self.assertEqual(self.row(cr)["status"], state)
                out = cancel_scheduled_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="c1", environ=self.env)
                self.assertEqual(out.status, "CANCELLED")
                self.assertEqual(self.locks(cr), [])
                again = cancel_scheduled_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="c1", environ=self.env)
                self.assertTrue(again.replayed)
        self.assertFalse([t for t in self.store.workflow.timers.values() if t.status == "pending"])

    def test_cancel_rules(self) -> None:
        cr = self.budget_cr()
        for actor, code in (("m1", "cancel_forbidden"), ("", "cancel_forbidden")):
            with self.assertRaises(ChangeRequestError) as caught:
                cancel_scheduled_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id=actor, environ=self.env)
            self.assertEqual(caught.exception.code, code)
        with self.assertRaises(ExecutorDisabled):
            cancel_scheduled_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="c1",
                                            environ={"PTT_META_AGENT_CR_CORE_ENABLED": "1"})
        self.walk(cr, "QUEUED", "EXECUTING")
        with self.assertRaises(ChangeRequestError) as caught:
            cancel_scheduled_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="a1", environ=self.env)
        self.assertEqual(caught.exception.code, "status_conflict")
        other = self.budget_cr(oid="as-2", key="k2")
        self.assertEqual(cancel_scheduled_change_request(self.repo, tenant_id=TENANT, cr_id=other, actor_id="a1",
                                                         environ=self.env).status, "CANCELLED")

    def test_on_hold_expires_after_24_hours(self) -> None:
        cr = self.budget_cr()
        self.clock.now = NIGHT  # the ON_HOLD step is stamped with the store clock
        self.run_cr(cr)
        kept = resume_held_crs_live(self.repo, tenant_id=TENANT, gate=self.gate, fresh_facts=fresh(), environ=self.env,
                                    now=NIGHT + timedelta(hours=1))
        self.assertEqual([r.status for r in kept], ["ON_HOLD"])
        gone = resume_held_crs_live(self.repo, tenant_id=TENANT, gate=self.gate, fresh_facts=fresh(), environ=self.env,
                                    now=NIGHT + timedelta(hours=24))
        self.assertEqual([r.status for r in gone], ["EXPIRED"])
        self.assertEqual(self.locks(cr), [])

    def test_execute_after_waits_for_its_time(self) -> None:
        cr = self.budget_cr()
        self.row(cr)["execute_after"] = DAY + timedelta(minutes=10)
        out = self.run_cr(cr)
        self.assertEqual((out.status, out.outcome, out.retry_at), ("SCHEDULED", "not_due", DAY + timedelta(minutes=10)))
        self.assertEqual([t.kind for t in self.store.workflow.timers.values()], [TIMER_EXECUTE_AFTER])
        self.clock.advance(minutes=10)
        passed = run_executor_pass(self.repo, tenant_id=TENANT, gate=self.gate, fresh_facts=fresh(), environ=self.env,
                                   now=self.clock())
        self.assertEqual([t.kind for t in passed.timers], [TIMER_EXECUTE_AFTER])
        self.assertEqual([r.status for r in passed.results], ["SUCCESS"])

    def test_pass_expires_overdue_approvals_through_the_sla_timer(self) -> None:
        cr = self.create([ChangeItem("adset", "as-9", 100, 95)], risk_level="R2", key="sla")
        self.walk(cr, "POLICY_CHECK", "PENDING_APPROVAL")
        timer = schedule_approval_sla_timer(self.repo, tenant_id=TENANT, cr_id=cr, environ=self.env)
        self.assertEqual((timer.kind, timer.run_at), (TIMER_APPROVAL_SLA, DAY + timedelta(hours=4)))
        self.clock.advance(hours=4)
        run_executor_pass(self.repo, tenant_id=TENANT, gate=self.gate, environ=self.env, now=self.clock())
        self.assertEqual(self.row(cr)["status"], "EXPIRED")

    def test_tenant_isolation(self) -> None:
        cr = self.budget_cr()
        with self.assertRaises(ChangeRequestError) as caught:
            execute_change_request(self.repo, tenant_id=OTHER, cr_id=cr, gate=self.gate, environ=self.env, now=DAY)
        self.assertEqual(caught.exception.code, "not_found")
        passed = run_executor_pass(self.repo, tenant_id=OTHER, gate=self.gate, environ=self.env, now=DAY)
        self.assertEqual((passed.results, self.mock.calls), ([], []))


if __name__ == "__main__":
    unittest.main()
