"""GĐ3 D3 unit tests: Kill Switch K0–K5, Policy Engine step 1, hold/resume, and Part A regressions."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import unittest
from typing import Any

from ptt_meta.audit_stub import ListAuditSink
from ptt_meta.change_requests import (
    ChangeItem,
    InMemoryChangeRequestRepository,
    InMemoryChangeRequestStore,
    create_change_request,
    transition_change_request,
)
from ptt_meta.kill_switches import (
    E_KILL_SWITCH,
    E_KILL_SWITCH_STATE_UNKNOWN,
    FLAG as KS_FLAG,
    InMemoryKillSwitchStore,
    KillSwitchContext,
    KillSwitchDisabled,
    KillSwitchError,
    activate_kill_switch,
    deactivate_kill_switch,
    evaluate_kill_switches,
    format_k4_scope,
    resume_held_crs,
    should_stop_before_next_step,
)
from ptt_meta.meta_policy import simulate_policy
from ptt_meta.workflow_port import InMemoryWorkflowAdapter

PLATFORM_TENANT = "d1000000-0000-4000-8000-00000000000a"
TENANT_B = "d1000000-0000-4000-8000-00000000000b"
CLIENT_A = "c1000000-0000-4000-8000-00000000000a"
CLIENT_A2 = "c1000000-0000-4000-8000-0000000000a2"
CLIENT_B = "c1000000-0000-4000-8000-00000000000b"

ENV_ON = {
    KS_FLAG: "1",
    "PTT_META_AGENT_CR_CORE_ENABLED": "1",
    "PTT_META_AGENT_DEFAULT_TENANT_ID": PLATFORM_TENANT,
}


class FakeClock:
    def __init__(self) -> None:
        self.t = datetime(2026, 12, 19, 10, 0, 0, tzinfo=timezone.utc)

    def __call__(self) -> datetime:
        return self.t

    def advance(self, **kwargs: float) -> datetime:
        self.t = self.t + timedelta(**kwargs)
        return self.t


class ExplodingStore(InMemoryKillSwitchStore):
    def read_state(self, tenant_id: str, *, object_ids: Any, check_pins: bool) -> Any:
        raise ConnectionError("database unreachable")


def valid_policy_context(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "caps": ["meta_agent_rec:decide"],
        "in_client_scope": True,
        "data_age_minutes": 10,
        "hours_since_edit": 48,
        "seconds_since_edit": 3600,
        "learning_status": "SUCCESS",
        "local_time": "14:00",
    }
    base.update(overrides)
    return base


def make_cr_in_state(
    repo: InMemoryChangeRequestRepository,
    *,
    tenant_id: str = PLATFORM_TENANT,
    client_id: str = CLIENT_A,
    target_state: str = "SCHEDULED",
    object_id: str = "adset_1",
    object_level: str = "adset",
    action: str = "increase_budget",
    source: str = "agent",
    ad_account_id: str = "act_100",
    playbook_run_id: str | None = None,
    diff: dict[str, Any] | None = None,
    key_prefix: str = "k",
) -> str:
    created = create_change_request(
        repo,
        tenant_id=tenant_id,
        client_id=client_id,
        idempotency_key=f"{key_prefix}:create:{object_id}:{target_state}",
        source=source,
        action=action,
        items=[ChangeItem(object_level=object_level, object_id=object_id, old_value=100, new_value=110)],
        submitted_by="agent-runner",
        ad_account_id=ad_account_id,
        currency="VND",
        diff=diff if diff is not None else {"pct": 10, "currency": "VND"},
        environ=ENV_ON,
    )
    cr_id = created.change_request.id
    if playbook_run_id is not None:
        repo.store.rows[(tenant_id, cr_id)]["playbook_run_id"] = playbook_run_id
    chain_by_target = {
        "DRAFT": (),
        "PENDING_APPROVAL": (("DRAFT", "POLICY_CHECK"), ("POLICY_CHECK", "PENDING_APPROVAL")),
        "APPROVED": (
            ("DRAFT", "POLICY_CHECK"),
            ("POLICY_CHECK", "PENDING_APPROVAL"),
            ("PENDING_APPROVAL", "APPROVED"),
        ),
        "SCHEDULED": (
            ("DRAFT", "POLICY_CHECK"),
            ("POLICY_CHECK", "PENDING_APPROVAL"),
            ("PENDING_APPROVAL", "APPROVED"),
            ("APPROVED", "SCHEDULED"),
        ),
        "QUEUED": (
            ("DRAFT", "POLICY_CHECK"),
            ("POLICY_CHECK", "PENDING_APPROVAL"),
            ("PENDING_APPROVAL", "APPROVED"),
            ("APPROVED", "SCHEDULED"),
            ("SCHEDULED", "QUEUED"),
        ),
        "EXECUTING": (
            ("DRAFT", "POLICY_CHECK"),
            ("POLICY_CHECK", "PENDING_APPROVAL"),
            ("PENDING_APPROVAL", "APPROVED"),
            ("APPROVED", "SCHEDULED"),
            ("SCHEDULED", "QUEUED"),
            ("QUEUED", "EXECUTING"),
        ),
    }
    for idx, (src, dst) in enumerate(chain_by_target[target_state]):
        transition_change_request(
            repo,
            tenant_id=tenant_id,
            cr_id=cr_id,
            from_state=src,
            to_state=dst,
            idempotency_key=f"{key_prefix}:step:{idx}:{cr_id}",
            actor_id="approver-1",
            environ=ENV_ON,
        )
    return cr_id


class TestFlagsAndEmergencyK0(unittest.TestCase):
    def test_flag_off_does_not_touch_store_and_preserves_gd2_policy_output(self) -> None:
        exploding = ExplodingStore()
        res = evaluate_kill_switches(
            {"tenant_id": PLATFORM_TENANT, "client_id": CLIENT_A, "object_id": "adset_1"},
            store=exploding,
            environ={KS_FLAG: "0"},
        )
        self.assertFalse(res.blocked)
        self.assertIsNone(res.level)

        with self.assertRaises(KillSwitchDisabled):
            activate_kill_switch(
                InMemoryKillSwitchStore(),
                tenant_id=PLATFORM_TENANT,
                level="K1",
                actor="ops",
                reason="test",
                environ={KS_FLAG: "0"},
            )

        gd2_like = simulate_policy(
            {"code": "budget_increase", "pct": 10, "currency": "VND"},
            valid_policy_context(environ={KS_FLAG: "0"}),
        )
        self.assertEqual(gd2_like["stage"], "simulate")
        self.assertFalse(gd2_like["on_hold"])
        self.assertEqual(
            gd2_like["checks"][0],
            {
                "step": 1,
                "rule_id": "KILL_SWITCH",
                "result": "WARN",
                "explanation": "Kill switch chưa triển khai (GĐ3).",
            },
        )

    def test_k0_env_blocks_without_db_even_when_feature_flag_is_off(self) -> None:
        exploding = ExplodingStore()
        env = {KS_FLAG: "0", "PTT_META_AGENT_KILL_K0": "1"}
        res = evaluate_kill_switches({"tenant_id": TENANT_B}, store=exploding, environ=env)
        self.assertTrue(res.blocked)
        self.assertEqual(res.level, "K0")
        self.assertEqual(res.reason_code, E_KILL_SWITCH)
        self.assertEqual(res.detail.get("via"), "env")

        stop = should_stop_before_next_step({"tenant_id": TENANT_B}, store=exploding, environ=env)
        self.assertTrue(stop.stop)
        self.assertEqual(stop.suggested_state, "PARTIAL")
        self.assertEqual(stop.level, "K0")

        scored = simulate_policy(
            {"code": "budget_increase", "pct": 10, "currency": "VND"},
            valid_policy_context(environ=env, kill_switch_store=exploding),
        )
        self.assertEqual(scored["decision"], "DENY")
        self.assertEqual(scored["decision_code"], "DENY(KILL_SWITCH)")

    def test_db_failure_when_flag_on_fails_closed(self) -> None:
        exploding = ExplodingStore()
        res = evaluate_kill_switches(
            {"tenant_id": PLATFORM_TENANT},
            store=exploding,
            environ=ENV_ON,
        )
        self.assertTrue(res.blocked)
        self.assertIsNone(res.level)
        self.assertEqual(res.reason_code, E_KILL_SWITCH_STATE_UNKNOWN)

        missing_store = evaluate_kill_switches({"tenant_id": PLATFORM_TENANT}, store=None, environ=ENV_ON)
        self.assertTrue(missing_store.blocked)
        self.assertEqual(missing_store.reason_code, E_KILL_SWITCH_STATE_UNKNOWN)

        scored = simulate_policy(
            {"code": "budget_increase", "pct": 10, "currency": "VND"},
            valid_policy_context(tenant_id=PLATFORM_TENANT, kill_switch_store=exploding, environ=ENV_ON),
        )
        self.assertEqual(scored["decision"], "DENY")
        self.assertEqual(scored["decision_code"], "DENY(KILL_SWITCH)")
        self.assertEqual(scored["checks"][0]["reason_code"], E_KILL_SWITCH_STATE_UNKNOWN)


class TestPrecedenceTenantIsolationAndK5(unittest.TestCase):
    def test_precedence_k0_env_then_k0_db_then_k1_to_k5(self) -> None:
        store = InMemoryKillSwitchStore()
        activate_kill_switch(store, tenant_id=PLATFORM_TENANT, level="K0", actor="p1", reason="r0", environ=ENV_ON)
        activate_kill_switch(store, tenant_id=TENANT_B, level="K1", actor="a1", reason="r1", environ=ENV_ON)
        activate_kill_switch(
            store, tenant_id=TENANT_B, level="K2", scope_id=CLIENT_B, actor="a1", reason="r2", environ=ENV_ON
        )
        activate_kill_switch(
            store, tenant_id=TENANT_B, level="K3", scope_id="act_200", actor="a1", reason="r3", environ=ENV_ON
        )
        activate_kill_switch(
            store,
            tenant_id=TENANT_B,
            level="K4",
            scope_id=format_k4_scope("PB-13", CLIENT_B),
            actor="a1",
            reason="r4",
            environ=ENV_ON,
        )
        store.add_pin(tenant_id=TENANT_B, client_id=CLIENT_B, object_id="adset_99", actor_id="buyer")

        ctx = KillSwitchContext(
            tenant_id=TENANT_B,
            client_id=CLIENT_B,
            ad_account_id="act_200",
            playbook_code="PB-13",
            object_id="adset_99",
            source="playbook",
        )

        # 1) K0 env wins first
        r = evaluate_kill_switches(ctx, store=store, environ={**ENV_ON, "PTT_META_AGENT_KILL_K0": "1"})
        self.assertEqual((r.level, r.detail.get("via")), ("K0", "env"))

        # 2) K0 DB wins next across tenants
        r = evaluate_kill_switches(ctx, store=store, environ=ENV_ON)
        self.assertEqual((r.level, r.detail.get("via")), ("K0", "db"))

        # 3) Deactivate K0 DB -> K1 wins
        deactivate_kill_switch(store, tenant_id=PLATFORM_TENANT, level="K0", actor="p2", reason="ok", environ=ENV_ON)
        self.assertEqual(evaluate_kill_switches(ctx, store=store, environ=ENV_ON).level, "K1")

        # 4) Deactivate K1 -> K2 wins
        deactivate_kill_switch(store, tenant_id=TENANT_B, level="K1", actor="a2", reason="ok", environ=ENV_ON)
        self.assertEqual(evaluate_kill_switches(ctx, store=store, environ=ENV_ON).level, "K2")

        # 5) Deactivate K2 -> K3 wins
        deactivate_kill_switch(
            store, tenant_id=TENANT_B, level="K2", scope_id=CLIENT_B, actor="a2", reason="ok", environ=ENV_ON
        )
        self.assertEqual(evaluate_kill_switches(ctx, store=store, environ=ENV_ON).level, "K3")

        # 6) Deactivate K3 -> K4 wins
        deactivate_kill_switch(
            store, tenant_id=TENANT_B, level="K3", scope_id="act_200", actor="a2", reason="ok", environ=ENV_ON
        )
        self.assertEqual(evaluate_kill_switches(ctx, store=store, environ=ENV_ON).level, "K4")

        # 7) Deactivate K4 -> K5 (pin) wins
        deactivate_kill_switch(
            store,
            tenant_id=TENANT_B,
            level="K4",
            scope_id=format_k4_scope("PB-13", CLIENT_B),
            actor="a2",
            reason="ok",
            environ=ENV_ON,
        )
        k5 = evaluate_kill_switches(ctx, store=store, environ=ENV_ON)
        self.assertEqual((k5.level, k5.detail.get("via")), ("K5", "meta_object_pins"))

    def test_tenant_isolation_and_k0_platform_guard(self) -> None:
        store = InMemoryKillSwitchStore()
        activate_kill_switch(store, tenant_id=PLATFORM_TENANT, level="K1", actor="ops", reason="t1", environ=ENV_ON)
        activate_kill_switch(
            store, tenant_id=PLATFORM_TENANT, level="K3", scope_id="act_shared", actor="ops", reason="t1", environ=ENV_ON
        )
        store.add_pin(tenant_id=PLATFORM_TENANT, client_id=CLIENT_A, object_id="adset_same")

        other = evaluate_kill_switches(
            KillSwitchContext(
                tenant_id=TENANT_B,
                client_id=CLIENT_B,
                ad_account_id="act_shared",
                object_id="adset_same",
                source="agent",
            ),
            store=store,
            environ=ENV_ON,
        )
        self.assertFalse(other.blocked)

        with self.assertRaises(KillSwitchError) as ctx_err:
            activate_kill_switch(store, tenant_id=TENANT_B, level="K0", actor="bad", reason="try", environ=ENV_ON)
        self.assertEqual(ctx_err.exception.code, "k0_requires_platform_tenant")

        restricted = InMemoryKillSwitchStore(allow_k0_db_write=False)
        with self.assertRaises(KillSwitchError) as db_err:
            activate_kill_switch(
                restricted, tenant_id=PLATFORM_TENANT, level="K0", actor="app", reason="try", environ=ENV_ON
            )
        self.assertEqual(db_err.exception.code, "meta_kill_switches_k0_platform_only")

    def test_k5_pin_blocks_agent_and_playbook_allows_human_and_respects_until_at(self) -> None:
        clock = FakeClock()
        store = InMemoryKillSwitchStore(clock=clock)
        store.add_pin(
            tenant_id=PLATFORM_TENANT,
            client_id=CLIENT_A,
            object_id="adset_pin",
            until_at=clock() + timedelta(hours=2),
        )

        for blocked_src in ("agent", "playbook"):
            dec = evaluate_kill_switches(
                {"tenant_id": PLATFORM_TENANT, "client_id": CLIENT_A, "object_id": "adset_pin", "source": blocked_src},
                store=store,
                environ=ENV_ON,
            )
            self.assertTrue(dec.blocked)
            self.assertEqual(dec.level, "K5")

        for allowed_src in ("human", "rollback"):
            dec = evaluate_kill_switches(
                {"tenant_id": PLATFORM_TENANT, "client_id": CLIENT_A, "object_id": "adset_pin", "source": allowed_src},
                store=store,
                environ=ENV_ON,
            )
            self.assertFalse(dec.blocked)

        clock.advance(hours=3)
        expired_dec = evaluate_kill_switches(
            {"tenant_id": PLATFORM_TENANT, "client_id": CLIENT_A, "object_id": "adset_pin", "source": "agent"},
            store=store,
            environ=ENV_ON,
        )
        self.assertFalse(expired_dec.blocked)


class TestPolicyEngineStagesAndLifecycle(unittest.TestCase):
    def test_human_create_during_k1_is_warn_on_hold_while_pre_execute_is_deny(self) -> None:
        store = InMemoryKillSwitchStore()
        activate_kill_switch(store, tenant_id=PLATFORM_TENANT, level="K1", actor="admin", reason="freeze", environ=ENV_ON)

        human_create = simulate_policy(
            {"code": "budget_increase", "pct": 10, "currency": "VND"},
            valid_policy_context(
                stage="create",
                source="human",
                tenant_id=PLATFORM_TENANT,
                client_id=CLIENT_A,
                kill_switch_store=store,
                environ=ENV_ON,
            ),
        )
        self.assertNotEqual(human_create["decision"], "DENY")
        self.assertTrue(human_create["on_hold"])
        self.assertTrue(human_create["decision_code"].endswith(";ON_HOLD"))
        self.assertEqual(human_create["checks"][0]["result"], "WARN")
        self.assertEqual(human_create["checks"][0]["level"], "K1")

        human_pre_exec = simulate_policy(
            {"code": "budget_increase", "pct": 10, "currency": "VND"},
            valid_policy_context(
                stage="pre_execute",
                source="human",
                tenant_id=PLATFORM_TENANT,
                client_id=CLIENT_A,
                kill_switch_store=store,
                environ=ENV_ON,
            ),
        )
        self.assertEqual(human_pre_exec["decision"], "DENY")
        self.assertEqual(human_pre_exec["decision_code"], "DENY(KILL_SWITCH)")

        agent_create = simulate_policy(
            {"code": "budget_increase", "pct": 10, "currency": "VND"},
            valid_policy_context(
                stage="create",
                source="agent",
                tenant_id=PLATFORM_TENANT,
                client_id=CLIENT_A,
                kill_switch_store=store,
                environ=ENV_ON,
            ),
        )
        self.assertEqual(agent_create["decision"], "DENY")

    def test_activate_holds_approved_scheduled_queued_and_latches_executing_idempotently(self) -> None:
        clock = FakeClock()
        cr_store = InMemoryChangeRequestStore(clock=clock)
        repo = InMemoryChangeRequestRepository(cr_store)
        ks_store = InMemoryKillSwitchStore(clock=clock)
        audit = ListAuditSink()

        cr_draft = make_cr_in_state(repo, target_state="DRAFT", object_id="adset_draft", key_prefix="d")
        cr_pending = make_cr_in_state(repo, target_state="PENDING_APPROVAL", object_id="adset_pend", key_prefix="p")
        cr_approved = make_cr_in_state(repo, target_state="APPROVED", object_id="adset_app", key_prefix="a")
        cr_scheduled = make_cr_in_state(repo, target_state="SCHEDULED", object_id="adset_sch", key_prefix="s")
        cr_queued = make_cr_in_state(repo, target_state="QUEUED", object_id="adset_q", key_prefix="q")
        cr_exec = make_cr_in_state(repo, target_state="EXECUTING", object_id="adset_exec", key_prefix="e")
        cr_other_acc = make_cr_in_state(
            repo, target_state="SCHEDULED", object_id="adset_other", ad_account_id="act_999", key_prefix="o"
        )

        act = activate_kill_switch(
            ks_store,
            tenant_id=PLATFORM_TENANT,
            level="K3",
            scope_id="act_100",
            actor="admin-1",
            reason="CPA spike",
            cr_repo=repo,
            environ=ENV_ON,
            audit_sink=audit,
        )
        self.assertFalse(act.already_active)
        self.assertCountEqual(act.held_cr_ids, [cr_approved, cr_scheduled, cr_queued])
        self.assertEqual(act.flagged_executing_cr_ids, (cr_exec,))
        self.assertEqual(len(audit.events), 1)
        self.assertEqual(audit.events[0].action, "kill_switch.activated")

        # States verified
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_draft)]["status"], "DRAFT")
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_pending)]["status"], "PENDING_APPROVAL")
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_approved)]["status"], "ON_HOLD")
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_scheduled)]["status"], "ON_HOLD")
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_queued)]["status"], "ON_HOLD")
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_exec)]["status"], "EXECUTING")
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_other_acc)]["status"], "SCHEDULED")

        # Saga stop hook recommends PARTIAL before next step
        saga = should_stop_before_next_step(
            {"tenant_id": PLATFORM_TENANT, "ad_account_id": "act_100"},
            store=ks_store,
            cr_repo=repo,
            cr_id=cr_exec,
            environ=ENV_ON,
        )
        self.assertTrue(saga.stop)
        self.assertEqual(saga.suggested_state, "PARTIAL")

        # Second activate call is idempotent
        again = activate_kill_switch(
            ks_store,
            tenant_id=PLATFORM_TENANT,
            level="K3",
            scope_id="act_100",
            actor="admin-1",
            reason="CPA spike",
            cr_repo=repo,
            environ=ENV_ON,
            audit_sink=audit,
        )
        self.assertTrue(again.already_active)
        self.assertEqual(len(audit.events), 1)

    def test_k0_iterates_multiple_tenants_and_resume_rechecks_policy_and_expires_after_24h(self) -> None:
        clock = FakeClock()
        cr_store = InMemoryChangeRequestStore(clock=clock)
        repo = InMemoryChangeRequestRepository(cr_store)
        ks_store = InMemoryKillSwitchStore(clock=clock)
        audit = ListAuditSink()

        cr_ok = make_cr_in_state(
            repo,
            tenant_id=PLATFORM_TENANT,
            client_id=CLIENT_A,
            target_state="SCHEDULED",
            object_id="adset_ok",
            action="pause_review",
            key_prefix="ok",
        )
        cr_stale = make_cr_in_state(
            repo,
            tenant_id=PLATFORM_TENANT,
            client_id=CLIENT_A2,
            target_state="QUEUED",
            object_id="adset_stale",
            action="increase_budget",
            key_prefix="st",
        )
        cr_tenant_b = make_cr_in_state(
            repo,
            tenant_id=TENANT_B,
            client_id=CLIENT_B,
            target_state="APPROVED",
            object_id="adset_tb",
            action="increase_budget",
            key_prefix="tb",
        )

        act = activate_kill_switch(
            ks_store,
            tenant_id=PLATFORM_TENANT,
            level="K0",
            actor="platform-admin",
            reason="global incident",
            cr_repo=repo,
            environ=ENV_ON,
            audit_sink=audit,
        )
        self.assertCountEqual(act.held_cr_ids, [cr_ok, cr_stale, cr_tenant_b])
        self.assertEqual(cr_store.rows[(TENANT_B, cr_tenant_b)]["status"], "ON_HOLD")

        # Keep a K2 switch on CLIENT_B so Tenant B's CR stays ON_HOLD even after K0 is lifted
        activate_kill_switch(
            ks_store,
            tenant_id=TENANT_B,
            level="K2",
            scope_id=CLIENT_B,
            actor="tenant-b-admin",
            reason="client pause",
            environ=ENV_ON,
        )

        clock.advance(hours=2)

        def context_for(cr: Any) -> dict[str, Any]:
            if cr.id == cr_stale:
                return valid_policy_context(data_age_minutes=999)  # fails DATA_FRESHNESS at pre_execute
            return valid_policy_context()

        deact = deactivate_kill_switch(
            ks_store,
            tenant_id=PLATFORM_TENANT,
            level="K0",
            actor="platform-approver",
            reason="incident resolved",
            cr_repo=repo,
            resume=True,
            policy_context=context_for,
            environ=ENV_ON,
            audit_sink=audit,
        )
        self.assertTrue(deact.was_active)
        assert deact.resume is not None
        self.assertEqual(deact.resume.scheduled_cr_ids, (cr_ok,))
        self.assertEqual(deact.resume.expired_cr_ids, ())
        still_ids = {s.cr_id: s.reason for s in deact.resume.still_held}
        self.assertEqual(still_ids[cr_tenant_b], "kill_switch:K2")
        self.assertTrue(still_ids[cr_stale].startswith("policy_pre_execute:DENY("))
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_ok)]["status"], "SCHEDULED")
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_stale)]["status"], "ON_HOLD")

        # Advance past 24h from original ON_HOLD timestamp -> Tenant B CR expires once K2 is lifted
        clock.advance(hours=23)
        deact_b = deactivate_kill_switch(
            ks_store,
            tenant_id=TENANT_B,
            level="K2",
            scope_id=CLIENT_B,
            actor="tenant-b-approver",
            reason="resume after 25h",
            cr_repo=repo,
            resume=True,
            policy_context=valid_policy_context(),
            environ=ENV_ON,
            audit_sink=audit,
        )
        assert deact_b.resume is not None
        self.assertEqual(deact_b.resume.expired_cr_ids, (cr_tenant_b,))
        self.assertEqual(cr_store.rows[(TENANT_B, cr_tenant_b)]["status"], "EXPIRED")

        # Lock on adset_tb was released on EXPIRED so a fresh CR on the same object succeeds!
        fresh_id = make_cr_in_state(
            repo,
            tenant_id=TENANT_B,
            client_id=CLIENT_B,
            target_state="DRAFT",
            object_id="adset_tb",
            key_prefix="fresh",
        )
        self.assertNotEqual(fresh_id, cr_tenant_b)

        # Second hold + resume cycle on cr_ok works without idempotency key collision
        activate_kill_switch(
            ks_store,
            tenant_id=PLATFORM_TENANT,
            level="K1",
            actor="admin-1",
            reason="second wave",
            cr_repo=repo,
            environ=ENV_ON,
        )
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_ok)]["status"], "ON_HOLD")
        clock.advance(minutes=15)
        second_resume = deactivate_kill_switch(
            ks_store,
            tenant_id=PLATFORM_TENANT,
            level="K1",
            actor="approver-2",
            reason="clear second wave",
            cr_repo=repo,
            resume=True,
            policy_context=valid_policy_context(),
            environ=ENV_ON,
        )
        assert second_resume.resume is not None
        self.assertIn(cr_ok, second_resume.resume.scheduled_cr_ids)
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_ok)]["status"], "SCHEDULED")


if __name__ == "__main__":
    unittest.main()
