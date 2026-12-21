"""GĐ3 D8 part C: rollback CRs, 4.8.4 validity, object locks, exemptions and automatic rollback (in memory,
WriteQuotaGate + MetaWriteMock, FakeClock). No DB, no network, no model, no real Meta call."""
from __future__ import annotations

import unittest
from datetime import timedelta
from typing import Any

from ptt_meta.change_requests import ChangeItem, ChangeRequestError
from ptt_meta.cr_approvals import CrApprovalError, approve_change_request, reject_change_request
from ptt_meta.cr_rollback import (
    AUTO_ACTOR,
    RollbackDisabled,
    auto_rollback,
    missing_flags,
    request_rollback,
    reverse_action,
    run_rollback_pass,
)
from ptt_meta.cr_verify import run_verify_pass
from ptt_meta.write_gateway import PRIORITY_PROTECTIVE, priority_for
from tests.meta_agent_gd3_d7_support import ACT, TENANT, fresh
from tests.test_meta_agent_gd3_d8_verify import Base, stable, worse

K0 = "PTT_META_AGENT_KILL_K0"
SIGNERS = ("p1", "m1", "a1")


class RollbackBase(Base):
    def monitoring(self, **kw: Any) -> str:
        cr = super().monitoring(**kw)
        self.clock.advance(minutes=1)  # past the 30 s rule of the original write
        return cr

    def request(self, cr: str, actor: str = "c1", **kw: Any) -> Any:
        return request_rollback(self.repo, tenant_id=TENANT, cr_id=cr, actor_id=actor, reason="test",
                                mock=self.mock, fresh_facts=kw.pop("facts", fresh()), environ=self.env,
                                now=self.clock(), **kw)

    def approve_all(self, cr: str) -> str:
        for signer in SIGNERS:
            if self.row(cr)["status"] != "PENDING_APPROVAL":
                break
            try:
                approve_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id=signer, action={},
                                       context=fresh(), environ=self.env, now=self.clock(),
                                       stores={"write_gate": self.gate})
            except CrApprovalError:
                continue
        return self.row(cr)["status"]

    def run_pass(self, facts: Any = None) -> Any:
        return run_rollback_pass(self.repo, tenant_id=TENANT, gate=self.gate, fresh_facts=facts or fresh(),
                                 environ=self.env, now=self.clock())

    def holders(self, oid: str = "as-1") -> list[str]:
        return [cr for (tenant, level, obj), cr in self.store.locks.items() if obj == oid]

    def scheduled_rollback(self, cr: str) -> str:
        rb = self.request(cr).rollback_cr_id
        self.assertEqual(self.approve_all(rb), "SCHEDULED")
        return rb


class TestFlags(RollbackBase):
    def test_every_required_flag(self) -> None:
        cr = self.monitoring()
        names = ("PTT_META_AGENT_CR_CORE_ENABLED", "PTT_META_AGENT_EXECUTOR_ENABLED", "PTT_META_AGENT_ROLLBACK_ENABLED",
                 "PTT_META_AGENT_POLICY_LIVE_ENABLED")
        for name in names:
            env = {k: v for k, v in self.env.items() if k != name}
            with self.subTest(missing=name):
                self.assertEqual(missing_flags(env), [name])
                with self.assertRaises(RollbackDisabled):
                    request_rollback(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="c1", mock=self.mock, environ=env)
        self.assertEqual([r for r in self.store.rows.values() if r.get("source") == "rollback"], [])
        self.assertEqual(self.holders(), [cr])


class TestRequest(RollbackBase):
    def test_one_tap_creates_the_reversed_rollback_cr(self) -> None:
        cr = self.monitoring()
        locked_before = set(k for k, v in self.store.locks.items() if v == cr)
        out = self.request(cr)
        rb = out.rollback_cr_id
        row = self.row(rb)
        self.assertEqual((out.outcome, row["source"], row["parent_cr_id"], row["submitted_by"]),
                         ("created", "rollback", cr, "c1"))
        self.assertEqual([(i["object_id"], i["old_value"], i["new_value"]) for i in self.items(rb)], [("as-1", 95, 100)])
        self.assertEqual((row["precondition"], row["action"]), ({"daily_budget": 95}, "increase_budget"))
        self.assertEqual(row["idempotency_key"], f"rollback:{cr}:1")
        self.assertEqual(out.status, "PENDING_APPROVAL")  # create-stage policy + D6 approval, never skipped
        # AC-4: queued in the call itself.
        self.assertEqual(out.requested_at, out.queued_at)
        self.assertLessEqual(out.queued_at - out.requested_at, timedelta(minutes=1))
        # Locks moved to the rollback CR in the creating transaction: same objects, never unlocked.
        self.assertEqual(set(k for k, v in self.store.locks.items() if v == rb), locked_before)
        self.assertEqual(self.locks(cr), [])
        again = self.request(cr)
        self.assertEqual((again.rollback_cr_id, again.outcome), (rb, "replayed"))
        self.assertEqual(sum(r.get("source") == "rollback" for r in self.store.rows.values()), 1)
        self.assertEqual(self.row(cr)["meta_response"]["rollback"]["cr_id"], rb)

    def test_who_may_request(self) -> None:
        cr = self.monitoring()
        with self.assertRaises(ChangeRequestError) as caught:
            self.request(cr, actor="x1")
        self.assertEqual(caught.exception.code, "rollback_forbidden")
        with self.assertRaises(ChangeRequestError):
            request_rollback(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="c1", trigger="auto", mock=self.mock,
                             environ=self.env)
        self.assertEqual(self.request(cr, actor="a1").outcome, "created")
        other = self.monitoring(oid="as-2")
        self.store.approvals.append({"id": "s-2", "tenant_id": TENANT, "cr_id": other, "approver_id": "p1",
                                     "role": "approver", "decision": "approve", "comment": None,
                                     "decided_at": self.clock()})
        self.assertEqual(self.request(other, actor="p1").outcome, "created")

    def test_only_a_monitoring_cr_rolls_back(self) -> None:
        cr = self.success()
        with self.assertRaises(ChangeRequestError) as caught:
            self.request(cr)
        self.assertEqual(caught.exception.code, "status_conflict")

    def test_reverse_actions(self) -> None:
        self.assertEqual([reverse_action({"action": a, "object_level": lvl}) for a, lvl in (
            ("increase_budget", "adset"), ("decrease_budget", "adset"), ("pause_adset", "adset"), ("resume", "ad"),
            ("set_daily_budget", "adset"))], ["decrease_budget", "increase_budget", "resume", "pause_ad", "set_daily_budget"])

    def test_human_approved_change_needs_an_approver_of_the_same_level(self) -> None:
        cr = self.monitoring()
        self.row(cr)["risk_level"] = "R4"
        self.store.approvals.append({"id": "s-1", "tenant_id": TENANT, "cr_id": cr, "approver_id": "p1",
                                     "role": "approver", "decision": "approve", "comment": None,
                                     "decided_at": self.clock()})
        out = self.request(cr)
        self.assertEqual((out.status, out.risk_floor, self.row(out.rollback_cr_id)["risk_level"]),
                         ("PENDING_APPROVAL", "R4", "R4"))


class TestValidity(RollbackBase):
    def test_changed_or_missing_object_is_not_written(self) -> None:
        for n, (name, change) in enumerate((("object_changed", lambda o: o.update(daily_budget=130)),
                                            ("object_missing", None))):
            with self.subTest(case=name):
                oid = f"as-v{n}"
                cr = self.monitoring(oid=oid)
                if change is None:
                    del self.mock.objects[oid]
                else:
                    change(self.mock.objects[oid])
                out = self.request(cr)
                self.assertEqual((out.outcome, out.reason, out.rollback_cr_id), ("not_valid", name, None))
                row = self.row(cr)
                self.assertEqual((row["status"], row["verification_status"]), ("MONITORING", "degraded"))
                self.assertEqual(row["meta_response"]["verification"]["rollback_suggested"]["reason"], name)
                self.assertEqual(self.holders(oid), [cr])
        self.assertEqual([r for r in self.store.rows.values() if r.get("source") == "rollback"], [])

    def test_object_edited_after_the_request_cancels_the_rollback(self) -> None:
        cr = self.monitoring()
        rb = self.scheduled_rollback(cr)
        self.mock.objects["as-1"]["daily_budget"] = 140
        calls = len(self.mock.calls)
        out = self.run_pass()
        self.assertEqual(out.cancelled, [(rb, "object_changed")])
        self.assertEqual(len(self.mock.calls), calls)
        self.assertEqual(self.row(rb)["status"], "CANCELLED")
        self.assertEqual(self.holders(), [cr])  # handed back in the cancelling transaction
        self.assertEqual((self.row(cr)["status"], self.row(cr)["verification_status"]), ("MONITORING", "degraded"))


class TestLocksAndResult(RollbackBase):
    def test_rollback_ends_rolled_back_with_no_lock(self) -> None:
        cr = self.monitoring()
        meta = self.row(cr)["meta_response"]
        meta["cr_edits"] = [{"by": "p1"}]
        meta["kill_switch_halt"] = {"level": "K1"}
        rb = self.request(cr).rollback_cr_id
        self.assertEqual(self.holders(), [rb])
        self.assertEqual(self.approve_all(rb), "SCHEDULED")
        self.assertEqual(self.holders(), [rb])
        self.run_pass()
        self.assertEqual(self.mock.objects["as-1"]["daily_budget"], 100)  # AC-4: value = snapshot
        self.assertEqual((self.row(rb)["status"], self.row(rb)["verification_status"]), ("VERIFIED", "verified"))
        self.assertEqual((self.row(cr)["status"], self.row(cr)["verification_status"]), ("ROLLED_BACK", "rolled_back"))
        self.assertEqual(self.holders(), [])
        meta = self.row(cr)["meta_response"]
        self.assertEqual((meta["cr_edits"], meta["kill_switch_halt"], meta["execution"]["outcome"]),
                         ([{"by": "p1"}], {"level": "K1"}, "success"))
        self.assertEqual(meta["rollback"]["result"], "rolled_back")

    def test_failed_rollback_hands_the_lock_back(self) -> None:
        cr = self.monitoring()
        rb = self.scheduled_rollback(cr)
        self.mock.inject_fault("E_AUTH", object_id="as-1")
        out = self.run_pass()
        self.assertEqual(self.row(rb)["status"], "FAILED")
        self.assertEqual(self.holders(), [cr])
        self.assertEqual(out.settled, [(rb, "failed")])
        self.assertEqual(self.run_pass().settled, [])
        self.assertEqual(self.row(cr)["status"], "MONITORING")
        self.assertEqual(self.row(cr)["meta_response"]["rollback"]["result"], "failed")

    def test_rejected_rollback_hands_the_lock_back_and_a_new_request_works(self) -> None:
        cr = self.monitoring()
        rb = self.request(cr).rollback_cr_id
        self.assertEqual(self.row(rb)["status"], "PENDING_APPROVAL")
        reject_change_request(self.repo, tenant_id=TENANT, cr_id=rb, actor_id="p1", reason="no", environ=self.env,
                              now=self.clock())
        self.assertEqual((self.row(rb)["status"], self.holders()), ("REJECTED", [cr]))
        self.run_pass()
        second = self.request(cr)
        self.assertNotEqual(second.rollback_cr_id, rb)
        self.assertEqual(self.row(second.rollback_cr_id)["idempotency_key"], f"rollback:{cr}:2")
        self.assertEqual(self.holders(), [second.rollback_cr_id])


class TestExemptions(RollbackBase):
    def test_blackout_and_min_hours_do_not_stop_a_rollback(self) -> None:
        cr = self.monitoring()
        rb = self.scheduled_rollback(cr)
        self.clock.advance(hours=14)  # 03:00 in Ho Chi Minh
        self.run_pass(fresh(hours_since_edit=1))
        self.assertEqual(self.row(rb)["status"], "VERIFIED")
        self.assertEqual(self.row(cr)["status"], "ROLLED_BACK")

    def test_thirty_seconds_rule_still_applies(self) -> None:
        cr = self.monitoring()
        rb = self.scheduled_rollback(cr)
        self.gate.edit_stamps[(TENANT, "as-1")] = self.clock()
        self.run_pass()
        self.assertEqual(self.row(rb)["status"], "QUEUED")
        self.assertEqual(self.mock.objects["as-1"]["daily_budget"], 95)
        self.clock.advance(seconds=30)
        self.run_pass()
        self.assertEqual(self.row(cr)["status"], "ROLLED_BACK")

    def test_k0_blocks_the_send(self) -> None:
        cr = self.monitoring()
        rb = self.scheduled_rollback(cr)
        calls = len(self.mock.calls)
        self.env[K0] = "1"
        self.run_pass()
        self.assertEqual(self.row(rb)["status"], "ON_HOLD")
        self.assertEqual(len(self.mock.calls), calls)
        self.assertEqual(self.holders(), [rb])

    def test_rollback_priority_is_protective(self) -> None:
        self.assertEqual(priority_for(source="rollback", is_protective=False), PRIORITY_PROTECTIVE)


class TestAutoRollback(RollbackBase):
    def verify_pass(self, metrics: Any) -> Any:
        return run_verify_pass(self.repo, tenant_id=TENANT, mock=self.mock, metrics=lambda row, h: metrics,
                               fresh_facts=fresh(), environ=self.env, now=self.clock())

    def test_worsened_agent_change_creates_a_rollback_cr(self) -> None:
        cr = self.monitoring()
        self.clock.advance(hours=6)
        out = self.verify_pass(worse())
        self.assertEqual([(r.parent_cr_id, r.outcome) for r in out.rollbacks], [(cr, "created")])
        rb = out.rollbacks[0].rollback_cr_id
        self.assertEqual((self.row(rb)["submitted_by"], self.row(rb)["diff"]["trigger"]), (AUTO_ACTOR, "auto"))
        self.assertEqual(self.holders(), [rb])

    def test_human_change_is_only_suggested(self) -> None:
        cr = self.monitoring(source="human")
        self.clock.advance(hours=6)
        out = self.verify_pass(worse())
        self.assertEqual(out.rollbacks, [])
        self.assertEqual(self.row(cr)["meta_response"]["verification"]["rollback_suggested"]["why"],
                         "human_approved_change")
        direct = auto_rollback(self.repo, tenant_id=TENANT, cr_id=cr, mock=self.mock, environ=self.env, now=self.clock())
        self.assertEqual((direct.outcome, direct.reason), ("suggested", "human_approved_change"))
        self.assertEqual([r for r in self.store.rows.values() if r.get("source") == "rollback"], [])

    def test_second_automatic_rollback_in_72_hours_is_only_suggested(self) -> None:
        cr = self.monitoring()
        self.clock.advance(hours=6)
        rb = self.verify_pass(worse()).rollbacks[0].rollback_cr_id
        self.assertEqual(self.approve_all(rb), "SCHEDULED")
        self.run_pass()
        self.assertEqual(self.row(cr)["status"], "ROLLED_BACK")
        self.clock.advance(hours=1)
        again = self.monitoring(key="second")
        self.clock.advance(hours=6)
        out = self.verify_pass(worse())
        self.assertEqual([(r.parent_cr_id, r.outcome, r.reason) for r in out.rollbacks],
                         [(again, "suggested", "auto_rollback_cap")])
        self.assertEqual(sum(r.get("source") == "rollback" for r in self.store.rows.values()), 1)

    def test_stable_change_is_not_rolled_back(self) -> None:
        self.monitoring()
        self.clock.advance(hours=6)
        self.assertEqual(self.verify_pass(stable()).rollbacks, [])


if __name__ == "__main__":
    unittest.main()
