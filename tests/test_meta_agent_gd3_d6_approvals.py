"""GĐ3 D6 part B: approve / edit & approve / reject / cancel, policy at approve on the server clock,
SLA and EXPIRED, 24-hour no-recreate (in memory, no DB, no network, no model).

The Postgres side (append-only approvals, RLS, row locks, concurrency) is in test_meta_agent_gd3_d6_db.py.
"""
from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone
from typing import Any

from ptt_meta.change_requests import (
    FLAG as CR_FLAG,
    ChangeItem,
    ChangeRequestError,
    InMemoryChangeRequestRepository,
    InMemoryChangeRequestStore,
    create_change_request,
    transition_change_request,
)
from ptt_meta.cr_approvals import (
    EDIT_COMMENT_PREFIX,
    ERROR_CODES,
    FLAG,
    SLA_ACTOR,
    ApprovalBlockedByPolicy,
    ApprovalSlaExpired,
    CrApprovalDisabled,
    CrApprovalError,
    PolicyLiveRequired,
    approval_sla_deadline,
    approve_change_request,
    cancel_change_request,
    edit_and_approve_change_request,
    expire_overdue_approvals,
    recently_expired_identical,
    reject_change_request,
    server_policy_context,
    sla_risk,
)
from ptt_meta.policy_params import POLICY_LIVE_FLAG, PolicyDocument

TENANT = "d1000000-0000-4000-8000-00000000000a"
OTHER = "d1000000-0000-4000-8000-00000000000b"
CLIENT = "d1000000-0000-4000-8000-0000000000ca"
ENV = {CR_FLAG: "1", POLICY_LIVE_FLAG: "1", FLAG: "1"}
HCM = "Asia/Ho_Chi_Minh"
LA = "America/Los_Angeles"
T0 = datetime(2026, 12, 19, 6, 0, tzinfo=timezone.utc)  # CR enters PENDING_APPROVAL (13:00 in HCM)
NOON_HCM = datetime(2026, 12, 19, 7, 0, tzinfo=timezone.utc)  # 14:00 in HCM
DEC = {"code": "budget_decrease", "pct": 5, "currency": "VND", "object_id": "as-1"}
ACT_R4 = {"code": "activate", "object_id": "as-1", "currency": "VND", "daily_budget": 1_000_000}
R4_PARAMS = {"new_campaign.daily_budget_r4_threshold": {"value": 50, "currency": "USD"}}
PF_PASS = {"ran": True, "verdict": "PASS", "checks": [{"rule_id": "FR-10.10", "verdict": "PASS", "reason": "x"}],
           "ruleset_version": "gd2-c9"}
ROLES = [("m1", "media_buyer"), ("m2", "media_buyer"), ("p1", "approver"), ("p2", "approver"),
         ("a1", "admin_tenant"), ("x1", "account_manager"), ("c1", "media_buyer"), ("c1", "approver")]


def fresh(**kw: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "caps": ["meta_agent_rec:decide"], "in_client_scope": True, "data_age_minutes": 10,
        "learning_status": "SUCCESS", "days_since_significant_edit": 30, "batches_this_week": 0,
        "days_since_last_scale_step": 10, "hours_since_edit": 48, "seconds_since_edit": 3600,
        "cr_count_today": 0, "shift_pct_today": 0, "budget_changes_24h": [],
    }
    base.update(kw)
    return base


class Base(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = T0
        self.store = InMemoryChangeRequestStore(clock=lambda: self.clock)
        self.repo = InMemoryChangeRequestRepository(self.store)
        self.store.role_assignments.extend((TENANT, user, role) for user, role in ROLES)
        self.store.role_assignments.append((OTHER, "p9", "approver"))

    def pending(self, risk: str | None = "R2", key: str = "k1", object_id: str = "as-1", tz: str | None = HCM,
                submitted_by: str = "c1", items: list[ChangeItem] | None = None, source: str = "agent",
                at: datetime | None = None, action: str = "decrease_budget", diff: dict[str, Any] | None = None) -> str:
        if at is not None:
            self.clock = at
        res = create_change_request(
            self.repo, tenant_id=TENANT, client_id=CLIENT, submitted_by=submitted_by, source=source, idempotency_key=key,
            items=items or [ChangeItem("adset", object_id, 100, 95)], action=action, risk_level=risk,
            account_timezone=tz, ad_account_id="act_1", currency="VND", diff=diff, environ={CR_FLAG: "1"},
        )
        cr = res.change_request.id
        for a, b in (("DRAFT", "POLICY_CHECK"), ("POLICY_CHECK", "PENDING_APPROVAL")):
            transition_change_request(self.repo, tenant_id=TENANT, cr_id=cr, from_state=a, to_state=b,
                                      idempotency_key=f"t:{a}", environ={CR_FLAG: "1"})
        return cr

    def approve(self, cr: str, actor: str, *, action: dict[str, Any] | None = None, now: datetime = NOON_HCM,
                environ: dict[str, str] | None = None, context: dict[str, Any] | None = None, **kw: Any):
        return approve_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id=actor, action=dict(action or DEC),
                                      context=fresh() if context is None else context, now=now,
                                      environ=ENV if environ is None else environ, **kw)

    def row(self, cr: str) -> dict[str, Any]:
        return self.store.rows[(TENANT, cr)]

    def code(self, call: Any) -> str:
        with self.assertRaises(ChangeRequestError) as caught:
            call()
        return caught.exception.code

    def keys(self, cr: str) -> list[str]:
        return [s.idempotency_key for s in self.store.workflow.steps if s.workflow_id == f"cr:{cr}"]


class TestFlags(Base):
    def test_every_flag_is_needed_and_nothing_changes(self) -> None:
        cr = self.pending()
        for env in ({}, {CR_FLAG: "1"}, {FLAG: "1"}, {CR_FLAG: "1", POLICY_LIVE_FLAG: "1"}, {FLAG: "1", POLICY_LIVE_FLAG: "1"}):
            with self.subTest(env=env):
                with self.assertRaises(CrApprovalDisabled):
                    self.approve(cr, "m1", environ=env)
                with self.assertRaises(CrApprovalDisabled):
                    reject_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="m1", reason="x", environ=env)
                with self.assertRaises(CrApprovalDisabled):
                    cancel_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="c1", environ=env)
                with self.assertRaises(CrApprovalDisabled):
                    expire_overdue_approvals(self.repo, tenant_id=TENANT, now=T0 + timedelta(days=9), environ=env)
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")
        self.assertEqual((self.store.approvals, self.store.evaluations), ([], []))

    def test_policy_live_off_fails_closed_for_approve_only(self) -> None:
        cr = self.pending()
        env = {CR_FLAG: "1", FLAG: "1"}
        with self.assertRaises(PolicyLiveRequired):
            self.approve(cr, "m1", environ=env)
        with self.assertRaises(PolicyLiveRequired):
            edit_and_approve_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="m1", edits={"new_value": 90},
                                            action=DEC, now=NOON_HCM, environ=env)
        self.assertEqual(self.store.approvals, [])
        out = reject_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="m1", reason="no", environ=env, now=NOON_HCM)
        self.assertEqual(out.states, ("REJECTED",))

    def test_error_codes_listed(self) -> None:
        self.assertEqual(len(set(ERROR_CODES)), 11)


class TestSigning(Base):
    def test_r2_one_media_buyer_schedules(self) -> None:
        cr = self.pending("R2")
        out = self.approve(cr, "m1", comment="ok")
        self.assertEqual(out.states, ("APPROVED", "SCHEDULED"))
        self.assertEqual((out.decision_code, out.missing_steps, out.replayed), ("REQUIRE_APPROVAL(R2)", (), False))
        self.assertEqual(self.row(cr)["status"], "SCHEDULED")
        self.assertEqual((self.row(cr)["approved_by"], self.row(cr)["policy_evaluation_id"]), ("m1", out.evaluation_id))
        self.assertEqual([(a["approver_id"], a["role"], a["decision"], a["comment"]) for a in self.store.approvals],
                         [("m1", "media_buyer", "approve", "ok")])
        self.assertEqual(self.store.evaluations[0]["stage"], "approve")
        self.assertEqual(len(self.store.locks), 1)
        self.assertIn(f"approval:{cr}:approved", self.keys(cr))
        self.assertIn(f"approval:{cr}:scheduled", self.keys(cr))

    def test_r3_needs_media_buyer_and_approver(self) -> None:
        cr = self.pending("R3")
        first = self.approve(cr, "p1")
        self.assertEqual((first.states, first.missing_steps), (("PENDING_APPROVAL",), (("media_buyer",),)))
        self.assertEqual(self.code(lambda: self.approve(cr, "p2")), "role_not_allowed")
        done = self.approve(cr, "m1")
        self.assertEqual(done.states, ("APPROVED", "SCHEDULED"))
        self.assertEqual([s.approver_id for s in done.signatures], ["p1", "m1"])

    def test_r4_approver_and_admin_two_people(self) -> None:
        cr = self.pending("R4")
        self.assertEqual(self.code(lambda: self.approve(cr, "m1")), "role_not_allowed")
        self.assertEqual(self.approve(cr, "a1").missing_steps, (("approver",),))
        self.assertEqual(self.approve(cr, "p1").states, ("APPROVED", "SCHEDULED"))

    def test_self_approval_and_wrong_role(self) -> None:
        cr = self.pending("R2")
        self.assertEqual(self.code(lambda: self.approve(cr, "c1")), "self_approval_forbidden")
        self.assertEqual(self.code(lambda: self.approve(cr, "x1")), "role_not_allowed")
        self.assertEqual(self.code(lambda: self.approve(cr, "nobody")), "role_not_allowed")
        self.assertEqual(self.code(lambda: self.approve(cr, "p9")), "role_not_allowed")  # approver of another tenant
        self.assertEqual((self.store.approvals, self.store.evaluations), ([], []))
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")

    def test_replay_same_signer(self) -> None:
        cr = self.pending("R3")
        self.approve(cr, "p1")
        again = self.approve(cr, "p1", context=fresh(data_age_minutes=99))
        self.assertTrue(again.replayed)
        self.assertEqual((len(self.store.approvals), len(self.store.evaluations)), (1, 1))
        self.approve(cr, "m1")
        final = self.approve(cr, "m1")
        self.assertEqual((final.replayed, final.states), (True, ("SCHEDULED",)))

    def test_status_conflict_and_not_found(self) -> None:
        cr = self.pending("R2")
        self.approve(cr, "m1")
        self.assertEqual(self.code(lambda: self.approve(cr, "m2")), "status_conflict")
        self.assertEqual(self.code(lambda: self.approve("d1000000-0000-4000-8000-0000000000ff", "m1")), "not_found")

    def test_recheck_raises_r2_to_r4(self) -> None:
        # The policy action is built from the stored CR, so the CR itself is the activation (resume -> activate)
        # and the R4 threshold is an active tenant policy; the caller's action and params are ignored.
        self.store.policies.append((TENANT, PolicyDocument(id="pol-r4", scope="tenant", scope_id=TENANT, version=1,
                                                           document=R4_PARAMS)))
        cr = self.pending("R2", action="resume", items=[ChangeItem("adset", "as-1", "PAUSED", "ACTIVE")],
                          diff={"daily_budget": ACT_R4["daily_budget"]})
        kw = {"action": ACT_R4, "params": R4_PARAMS, "context": fresh(preflight=PF_PASS)}
        self.assertEqual(self.code(lambda: self.approve(cr, "m1", **kw)), "role_not_allowed")
        self.assertEqual(self.store.evaluations, [])  # rolled back with the refusal
        first = self.approve(cr, "p1", **kw)
        self.assertEqual((first.risk_level, first.states, first.missing_steps), ("R4", ("PENDING_APPROVAL",), (("admin_tenant",),)))
        self.assertEqual(self.row(cr)["risk_level"], "R4")
        self.assertEqual(self.approve(cr, "a1", **kw).states, ("APPROVED", "SCHEDULED"))

    def test_lower_recheck_never_lowers_stored_risk(self) -> None:
        cr = self.pending("R4")
        out = self.approve(cr, "p1")
        self.assertEqual((out.risk_level, out.missing_steps), ("R4", (("admin_tenant",),)))

    def test_fr810_notifies_admin_when_no_valid_signer_left(self) -> None:
        self.store.role_assignments[:] = [(TENANT, "p1", "approver"), (TENANT, "a1", "admin_tenant"), (TENANT, "c2", "approver")]
        cr = self.pending("R4", submitted_by="a1")
        out = self.approve(cr, "p1")
        self.assertEqual((out.approvers["notify_admin_tenant"], out.approvers["admin_user_refs"]), (True, ["a1"]))
        ok = self.pending("R4", key="k2", object_id="as-2", submitted_by="c2")
        self.assertFalse(self.approve(ok, "p1").approvers["notify_admin_tenant"])


class TestPolicyAtApprove(Base):
    def test_deny_keeps_pending_and_evaluation_without_signature(self) -> None:
        cr = self.pending("R2")
        with self.assertRaises(ApprovalBlockedByPolicy) as caught:
            self.approve(cr, "m1", context=fresh(data_age_minutes=99))
        err = caught.exception
        self.assertEqual(err.decision_code, "DENY(E_STALE_DATA)")
        self.assertIn("E_STALE_DATA", err.reason_codes)
        self.assertEqual(self.store.approvals, [])
        self.assertEqual([e["id"] for e in self.store.evaluations], [err.evaluation_id])
        self.assertEqual(self.store.evaluations[0]["stage"], "approve")
        self.assertEqual((self.row(cr)["status"], self.row(cr)["policy_evaluation_id"]), ("PENDING_APPROVAL", err.evaluation_id))
        self.assertEqual(len(self.store.locks), 1)
        self.assertEqual(self.approve(cr, "m1").states, ("APPROVED", "SCHEDULED"))

    def test_blackout_boundary_in_cr_timezone(self) -> None:
        held_cr = self.pending("R2", at=datetime(2026, 12, 19, 22, 0, tzinfo=timezone.utc))
        held = self.approve(held_cr, "m1", now=datetime(2026, 12, 19, 22, 59, tzinfo=timezone.utc))  # 05:59 HCM
        self.assertEqual((held.states, held.on_hold), (("APPROVED", "SCHEDULED", "ON_HOLD"), True))
        self.assertEqual(self.row(held_cr)["status"], "ON_HOLD")
        self.assertEqual(len([k for k in self.store.locks.values() if k == held_cr]), 1)
        self.assertIn(f"approval:{held_cr}:on_hold", self.keys(held_cr))
        free_cr = self.pending("R2", key="k2", object_id="as-2")
        free = self.approve(free_cr, "m1", now=datetime(2026, 12, 19, 23, 0, tzinfo=timezone.utc))  # 06:00 HCM
        self.assertEqual(free.states, ("APPROVED", "SCHEDULED"))

    def test_forged_local_time_is_ignored(self) -> None:
        night = self.pending("R2", at=datetime(2026, 12, 19, 19, 0, tzinfo=timezone.utc))  # 20:00 UTC = 03:00 HCM, caller claims noon
        out = self.approve(night, "m1", now=datetime(2026, 12, 19, 20, 0, tzinfo=timezone.utc),
                           context=fresh(local_time="12:00", account_timezone=LA))
        self.assertEqual(out.states[-1], "ON_HOLD")
        self.assertEqual(out.context_audit["dropped_keys"], ["account_timezone", "local_time"])
        self.assertEqual(out.context_audit["caller_account_timezone"], LA)
        day = self.pending("R2", key="k2", object_id="as-2")  # 07:00 UTC = 14:00 HCM, caller claims 03:00
        self.assertEqual(self.approve(day, "m1", context=fresh(local_time="03:00")).states[-1], "SCHEDULED")

    def test_same_instant_two_timezones(self) -> None:
        moment = datetime(2026, 12, 19, 22, 30, tzinfo=timezone.utc)
        hcm = self.pending("R2", tz=HCM, at=moment - timedelta(hours=1))
        la = self.pending("R2", key="k2", object_id="as-2", tz=LA)
        self.assertEqual(self.approve(hcm, "m1", now=moment).states[-1], "ON_HOLD")  # 05:30
        self.assertEqual(self.approve(la, "m1", now=moment).states[-1], "SCHEDULED")  # 14:30

    def test_cr_without_timezone_holds(self) -> None:
        cr = self.pending("R2", tz=None)
        out = self.approve(cr, "m1", context=fresh(local_time="14:00", account_timezone=HCM))
        self.assertEqual(out.states[-1], "ON_HOLD")
        self.assertIn("E_BLACKOUT_TIME_UNKNOWN", self.store.evaluations[0]["checks"])

    def test_kill_switch_holds_at_approve(self) -> None:
        cr = self.pending("R2")
        out = self.approve(cr, "m1", environ={**ENV, "PTT_META_AGENT_KILL_K0": "1"})
        self.assertEqual(out.states, ("APPROVED", "SCHEDULED", "ON_HOLD"))

    def test_server_context(self) -> None:
        ctx, audit = server_policy_context({"local_time": "12:00", "now": "2020-01-01T00:00:00Z", "tenant_id": OTHER,
                                            "client_id": "x", "data_age_minutes": 5},
                                           cr_row={"tenant_id": TENANT, "client_id": CLIENT, "account_timezone": HCM,
                                                   "source": "human", "external_account_id": "act_1"}, now=NOON_HCM)
        self.assertNotIn("local_time", ctx)
        self.assertEqual((ctx["now"], ctx["account_timezone"], ctx["tenant_id"], ctx["client_id"], ctx["ad_account_id"]),
                         (NOON_HCM, HCM, TENANT, CLIENT, "act_1"))
        self.assertEqual(ctx["data_age_minutes"], 5)
        self.assertEqual(audit["caller_values_replaced"], {"tenant_id": OTHER, "client_id": "x"})
        with self.assertRaises(ValueError):
            server_policy_context({}, cr_row={}, now=datetime(2026, 12, 19, 7, 0))
        bare, _ = server_policy_context({"account_timezone": HCM}, cr_row={"account_timezone": None}, now=NOON_HCM)
        self.assertNotIn("account_timezone", bare)


class TestRejectAndCancel(Base):
    def test_reject_needs_reason_and_releases_locks(self) -> None:
        cr = self.pending("R3")
        for reason in ("", "   ", None):
            with self.subTest(reason=reason):
                self.assertEqual(self.code(lambda: reject_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="p1",
                                                                         reason=reason, environ=ENV, now=NOON_HCM)), "reason_required")
        out = reject_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="p1", reason="sai ngân sách", environ=ENV, now=NOON_HCM)
        self.assertEqual((out.states, self.row(cr)["status"]), (("REJECTED",), "REJECTED"))
        self.assertEqual(self.store.locks, {})
        self.assertEqual([(a["decision"], a["comment"], a["role"]) for a in self.store.approvals], [("reject", "sai ngân sách", "approver")])
        again = reject_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="p1", reason="x", environ=ENV, now=NOON_HCM)
        self.assertTrue(again.replayed)
        self.assertEqual(len(self.store.approvals), 1)

    def test_reject_refusals(self) -> None:
        cr = self.pending("R4")
        call = lambda actor: reject_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id=actor, reason="r", environ=ENV, now=NOON_HCM)  # noqa: E731
        self.assertEqual(self.code(lambda: call("c1")), "self_approval_forbidden")
        self.assertEqual(self.code(lambda: call("m1")), "role_not_allowed")
        self.approve(cr, "p1")
        self.assertEqual(self.code(lambda: call("p1")), "duplicate_approval")
        null_risk = self.pending(None, key="k2", object_id="as-2")
        self.assertEqual(self.code(lambda: reject_change_request(self.repo, tenant_id=TENANT, cr_id=null_risk, actor_id="m1",
                                                                 reason="r", environ=ENV, now=NOON_HCM)), "role_not_allowed")

    def test_cancel(self) -> None:
        cr = self.pending("R2")
        self.assertEqual(self.code(lambda: cancel_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="m1", environ=ENV)),
                         "cancel_forbidden")
        out = cancel_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="c1", reason="đổi ý", environ=ENV)
        self.assertEqual((out.states, self.row(cr)["status"], self.store.locks, self.store.approvals), (("CANCELLED",), "CANCELLED", {}, []))
        self.assertTrue(cancel_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="c1", environ=ENV).replayed)
        by_admin = self.pending("R2", key="k2", object_id="as-2")
        self.assertEqual(cancel_change_request(self.repo, tenant_id=TENANT, cr_id=by_admin, actor_id="a1", environ=ENV).states, ("CANCELLED",))
        done = self.pending("R2", key="k3", object_id="as-3")
        self.approve(done, "m1")
        self.assertEqual(self.code(lambda: cancel_change_request(self.repo, tenant_id=TENANT, cr_id=done, actor_id="c1", environ=ENV)),
                         "status_conflict")


class TestSla(Base):
    def test_deadlines(self) -> None:
        self.assertEqual([sla_risk(r) for r in ("R0", "R1", "R2", "R3", "R4", None, "R9")], ["R2", "R2", "R2", "R3", "R4", "R4", "R4"])
        self.assertEqual(approval_sla_deadline({"risk_level": "R2"}, T0), T0 + timedelta(hours=4))
        self.assertEqual(approval_sla_deadline({"risk_level": "R3"}, T0), T0 + timedelta(hours=24))
        self.assertEqual(approval_sla_deadline({"risk_level": "R2", "expires_at": T0}, None), T0)
        self.assertIsNone(approval_sla_deadline({"risk_level": "R2"}, None))

    def test_r2_boundary_on_approve(self) -> None:
        early = self.pending("R2")
        self.assertEqual(self.approve(early, "m1", now=T0 + timedelta(hours=4) - timedelta(microseconds=1)).states[-1], "SCHEDULED")
        late = self.pending("R2", key="k2", object_id="as-2")
        with self.assertRaises(ApprovalSlaExpired) as caught:
            self.approve(late, "m1", now=T0 + timedelta(hours=4))
        self.assertEqual(caught.exception.result.states, ("EXPIRED",))
        self.assertEqual(self.row(late)["status"], "EXPIRED")
        self.assertNotIn(late, self.store.locks.values())
        self.assertEqual([a for a in self.store.approvals if a["cr_id"] == late], [])
        step = [s for s in self.store.workflow.steps if s.idempotency_key == f"sla:expire:{late}"][0]
        self.assertEqual((step.actor_id, step.reason), (SLA_ACTOR, "approval_sla_expired"))

    def test_reject_after_deadline_expires(self) -> None:
        cr = self.pending("R3")
        with self.assertRaises(ApprovalSlaExpired):
            reject_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="p1", reason="r", environ=ENV,
                                  now=T0 + timedelta(hours=24))
        self.assertEqual(self.row(cr)["status"], "EXPIRED")

    def test_expire_overdue_is_idempotent(self) -> None:
        r2 = self.pending("R2")
        r3 = self.pending("R3", key="k2", object_id="as-2")
        r4 = self.pending("R4", key="k3", object_id="as-3")
        self.assertEqual(expire_overdue_approvals(self.repo, tenant_id=TENANT, now=T0 + timedelta(hours=4) - timedelta(seconds=1), environ=ENV), [])
        first = expire_overdue_approvals(self.repo, tenant_id=TENANT, now=T0 + timedelta(hours=4), environ=ENV)
        self.assertEqual([r.change_request.id for r in first], [r2])
        both = expire_overdue_approvals(self.repo, tenant_id=TENANT, now=T0 + timedelta(hours=24), environ=ENV)
        self.assertEqual(sorted(r.change_request.id for r in both), sorted([r3, r4]))
        self.assertEqual(expire_overdue_approvals(self.repo, tenant_id=TENANT, now=T0 + timedelta(days=5), environ=ENV), [])
        self.assertEqual(self.store.locks, {})
        self.assertEqual(expire_overdue_approvals(self.repo, tenant_id=OTHER, now=T0 + timedelta(days=5), environ=ENV), [])

    def test_limit(self) -> None:
        for i in range(3):
            self.pending("R2", key=f"k{i}", object_id=f"as-{i}")
        self.assertEqual(len(expire_overdue_approvals(self.repo, tenant_id=TENANT, now=T0 + timedelta(hours=5), limit=2, environ=ENV)), 2)
        self.assertEqual(len(expire_overdue_approvals(self.repo, tenant_id=TENANT, now=T0 + timedelta(hours=5), limit=2, environ=ENV)), 1)


class TestNoRecreate(Base):
    def test_identical_expired_blocks_for_24_hours(self) -> None:
        cr = self.pending("R2")
        expired_at = T0 + timedelta(hours=4)
        self.clock = expired_at
        expire_overdue_approvals(self.repo, tenant_id=TENANT, now=expired_at, environ=ENV)
        look = lambda **kw: recently_expired_identical(self.repo, tenant_id=TENANT, object_level="adset", object_id="as-1",  # noqa: E731
                                                       action="decrease_budget", **kw)
        self.assertEqual(look(new_value=95, now=expired_at + timedelta(hours=23)), {"blocked": True, "cr_ids": [cr], "overridden": False})
        self.assertFalse(look(new_value=95, now=expired_at + timedelta(hours=24))["blocked"])
        self.assertFalse(look(new_value=80, now=expired_at + timedelta(hours=1))["blocked"])
        self.assertTrue(look(new_value=80, compare_value=False, now=expired_at + timedelta(hours=1))["blocked"])
        worse = look(new_value=95, conditions_clearly_worse=True, now=expired_at + timedelta(hours=1))
        self.assertEqual((worse["blocked"], worse["overridden"]), (False, True))
        other = recently_expired_identical(self.repo, tenant_id=OTHER, object_level="adset", object_id="as-1",
                                           action="decrease_budget", new_value=95, now=expired_at + timedelta(hours=1))
        self.assertFalse(other["blocked"])


class TestEditAndApprove(Base):
    def edit(self, cr: str, actor: str, edits: dict[str, Any], action: dict[str, Any] | None = None, **kw: Any):
        return edit_and_approve_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id=actor, edits=edits,
                                               action=dict(action or {**DEC, "pct": 10}), context=kw.pop("context", fresh()),
                                               now=NOON_HCM, environ=ENV, **kw)

    def test_edit_voids_earlier_signatures(self) -> None:
        cr = self.pending("R3")
        first = self.approve(cr, "m1")
        out = self.edit(cr, "p1", {"new_value": 90, "diff": {"pct": -10}}, comment="giảm 10%")
        self.assertEqual((out.states, out.missing_steps), (("PENDING_APPROVAL",), (("media_buyer",),)))
        self.assertEqual([s.approver_id for s in out.signatures], ["p1"])
        row = self.row(cr)
        self.assertEqual((row["new_value"], row["diff"]), ({"value": 90}, {"pct": -10}))
        self.assertEqual([i["new_value"] for i in self.store.items if i["cr_id"] == cr], [90])
        edit = row["meta_response"]["cr_edits"][0]
        self.assertEqual((edit["by"], edit["previous"]["new_value"], edit["fields"]), ("p1", {"value": 95}, ["diff", "new_value"]))
        self.assertEqual(edit["void_approval_ids"], [s.id for s in first.signatures])
        self.assertEqual(self.store.approvals[-1]["comment"], EDIT_COMMENT_PREFIX + "giảm 10%")
        self.assertEqual(self.code(lambda: self.approve(cr, "m1")), "duplicate_approval")
        self.assertEqual(self.approve(cr, "m2").states, ("APPROVED", "SCHEDULED"))

    def test_edit_denied_changes_nothing_but_the_evaluation(self) -> None:
        cr = self.pending("R2")
        with self.assertRaises(ApprovalBlockedByPolicy):
            self.edit(cr, "m1", {"new_value": 10}, context=fresh(data_age_minutes=99))
        row = self.row(cr)
        self.assertEqual((row["new_value"], row.get("meta_response"), row["status"]), ({"value": 95}, None, "PENDING_APPROVAL"))
        self.assertEqual((self.store.approvals, len(self.store.evaluations)), ([], 1))

    def test_edit_rules(self) -> None:
        cr = self.pending("R2", items=[ChangeItem("adset", "as-1", 100, 95), ChangeItem("adset", "as-2", 50, 45)])
        self.assertEqual(self.code(lambda: self.edit(cr, "m1", {})), "edit_empty")
        self.assertEqual(self.code(lambda: self.edit(cr, "m1", {"object_id": "x"})), "edit_field_unknown")
        self.assertEqual(self.code(lambda: self.edit(cr, "m1", {"new_value": 1})), "edit_items_required")
        self.assertEqual(self.code(lambda: self.edit(cr, "m1", {"items": {"as-9": 1}})), "edit_object_unknown")
        self.assertEqual(self.code(lambda: self.edit(cr, "c1", {"items": {"as-2": 40}})), "self_approval_forbidden")
        out = self.edit(cr, "m1", {"items": {"as-2": 40}})
        self.assertEqual(out.states, ("APPROVED", "SCHEDULED"))
        self.assertEqual(sorted((i["object_id"], i["new_value"]) for i in self.store.items if i["cr_id"] == cr),
                         [("as-1", 95), ("as-2", 40)])


if __name__ == "__main__":
    unittest.main()
