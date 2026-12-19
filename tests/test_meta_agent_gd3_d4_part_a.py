"""GĐ3 D4 Part A: follow-ups from the D3 review (kill switch re-sweep, halt clearing, K5 parent
campaign, opt-in 30s/object mode of the write mock)."""
from __future__ import annotations

import unittest
from datetime import datetime, timezone
from typing import Any

from ptt_meta.audit_stub import ListAuditSink
from ptt_meta.change_requests import InMemoryChangeRequestRepository, InMemoryChangeRequestStore
from ptt_meta.kill_switches import (
    E_KILL_SWITCH,
    InMemoryKillSwitchStore,
    K0FunctionOwnerCheck,
    activate_kill_switch,
    deactivate_kill_switch,
    evaluate_kill_switches,
    resume_held_crs,
    should_stop_before_next_step,
    verify_k0_function_owner,
)
from ptt_meta.meta_policy import simulate_policy
from ptt_meta.meta_write_mock import (
    E_BUDGET_CHANGE_LIMIT,
    E_EDIT_TOO_SOON,
    FakeClock as MockClock,
    MetaWriteMock,
    MetaWriteRequest,
)
from tests.test_meta_agent_gd3_d3_kill_switches import (
    CLIENT_A,
    CLIENT_A2,
    ENV_ON,
    PLATFORM_TENANT,
    FakeClock,
    make_cr_in_state,
    valid_policy_context,
)


class FlakyListStore(InMemoryKillSwitchStore):
    """Fails the first CR listing, as if the process died right after the switch row was written."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.fail_next_list = True

    def list_crs_in_states(self, cr_repo: Any, tenant_id: str, states: Any) -> Any:
        if self.fail_next_list:
            self.fail_next_list = False
            raise ConnectionError("lost connection mid-sweep")
        return super().list_crs_in_states(cr_repo, tenant_id, states)


def _new_world() -> tuple[FakeClock, InMemoryChangeRequestStore, InMemoryChangeRequestRepository]:
    clock = FakeClock()
    cr_store = InMemoryChangeRequestStore(clock=clock)
    return clock, cr_store, InMemoryChangeRequestRepository(cr_store)


class TestReactivateSweepsLeftovers(unittest.TestCase):
    def test_failure_after_switch_row_is_recovered_by_repeat_activate(self) -> None:
        clock, cr_store, repo = _new_world()
        ks_store = FlakyListStore(clock=clock)
        audit = ListAuditSink()
        cr_sch = make_cr_in_state(repo, target_state="SCHEDULED", object_id="adset_s", key_prefix="s")
        cr_exec = make_cr_in_state(repo, target_state="EXECUTING", object_id="adset_e", key_prefix="e")

        with self.assertRaises(ConnectionError):
            activate_kill_switch(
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
        self.assertTrue(any(s.active and s.level == "K3" for s in ks_store.switches))
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_sch)]["status"], "SCHEDULED")
        self.assertEqual(audit.events, [])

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
        self.assertEqual(again.held_cr_ids, (cr_sch,))
        self.assertEqual(again.flagged_executing_cr_ids, (cr_exec,))
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_sch)]["status"], "ON_HOLD")
        self.assertEqual(len(audit.events), 1)
        self.assertEqual(audit.events[0].action, "kill_switch.activated")
        self.assertTrue(audit.events[0].after["already_active"])
        first_halt = dict(cr_store.rows[(PLATFORM_TENANT, cr_exec)]["meta_response"]["kill_switch_halt"])

        clock.advance(minutes=5)
        third = activate_kill_switch(
            ks_store,
            tenant_id=PLATFORM_TENANT,
            level="K3",
            scope_id="act_100",
            actor="admin-2",
            reason="again",
            cr_repo=repo,
            environ=ENV_ON,
            audit_sink=audit,
        )
        self.assertTrue(third.already_active)
        self.assertEqual((third.held_cr_ids, third.flagged_executing_cr_ids), ((), ()))
        self.assertEqual(len(audit.events), 1)
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_exec)]["meta_response"]["kill_switch_halt"], first_halt)

    def test_new_activation_still_audits_already_active_false(self) -> None:
        clock, _, repo = _new_world()
        audit = ListAuditSink()
        activate_kill_switch(
            InMemoryKillSwitchStore(clock=clock),
            tenant_id=PLATFORM_TENANT,
            level="K1",
            actor="admin",
            reason="freeze",
            cr_repo=repo,
            environ=ENV_ON,
            audit_sink=audit,
        )
        self.assertEqual(len(audit.events), 1)
        self.assertFalse(audit.events[0].after["already_active"])


class TestClearHaltMarker(unittest.TestCase):
    def test_deactivate_clears_halt_unless_another_switch_still_blocks(self) -> None:
        clock, cr_store, repo = _new_world()
        ks_store = InMemoryKillSwitchStore(clock=clock)
        audit = ListAuditSink()
        cr_free = make_cr_in_state(repo, target_state="EXECUTING", object_id="adset_free", key_prefix="f")
        cr_still = make_cr_in_state(
            repo, client_id=CLIENT_A2, target_state="EXECUTING", object_id="adset_still", key_prefix="t"
        )
        activate_kill_switch(
            ks_store, tenant_id=PLATFORM_TENANT, level="K3", scope_id="act_100",
            actor="admin", reason="spike", cr_repo=repo, environ=ENV_ON,
        )
        activate_kill_switch(
            ks_store, tenant_id=PLATFORM_TENANT, level="K2", scope_id=CLIENT_A2,
            actor="admin", reason="client freeze", cr_repo=repo, environ=ENV_ON,
        )
        for cr_id in (cr_free, cr_still):
            self.assertIn("kill_switch_halt", cr_store.rows[(PLATFORM_TENANT, cr_id)]["meta_response"])

        out = deactivate_kill_switch(
            ks_store, tenant_id=PLATFORM_TENANT, level="K3", scope_id="act_100",
            actor="approver", reason="resolved", cr_repo=repo, resume=True,
            policy_context=valid_policy_context(), environ=ENV_ON, audit_sink=audit,
        )
        assert out.resume is not None
        self.assertEqual(out.resume.cleared_halt_cr_ids, (cr_free,))
        self.assertEqual(out.resume.kept_halt_cr_ids, (cr_still,))
        self.assertNotIn("kill_switch_halt", cr_store.rows[(PLATFORM_TENANT, cr_free)]["meta_response"])
        self.assertIn("kill_switch_halt", cr_store.rows[(PLATFORM_TENANT, cr_still)]["meta_response"])
        for cr_id in (cr_free, cr_still):
            self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_id)]["status"], "EXECUTING")
        cleared_events = [e for e in audit.events if e.action == "kill_switch.halt_cleared"]
        self.assertEqual([e.object_ref for e in cleared_events], [cr_free])

        saga = should_stop_before_next_step(
            {"tenant_id": PLATFORM_TENANT, "client_id": CLIENT_A, "ad_account_id": "act_100"},
            store=ks_store, cr_repo=repo, cr_id=cr_free, environ=ENV_ON,
        )
        self.assertFalse(saga.stop)

        deactivate_kill_switch(
            ks_store, tenant_id=PLATFORM_TENANT, level="K2", scope_id=CLIENT_A2,
            actor="approver", reason="resolved", environ=ENV_ON,
        )
        direct = resume_held_crs(
            ks_store, repo, tenant_id=PLATFORM_TENANT, level="K2", scope_id=CLIENT_A2,
            actor="approver", environ=ENV_ON, audit_sink=audit,
        )
        self.assertEqual(direct.cleared_halt_cr_ids, (cr_still,))
        self.assertNotIn("kill_switch_halt", cr_store.rows[(PLATFORM_TENANT, cr_still)]["meta_response"])

    def test_clear_cr_halt_is_tenant_scoped(self) -> None:
        clock, cr_store, repo = _new_world()
        ks_store = InMemoryKillSwitchStore(clock=clock)
        cr_exec = make_cr_in_state(repo, target_state="EXECUTING", object_id="adset_x", key_prefix="x")
        ks_store.flag_executing_cr(repo, tenant_id=PLATFORM_TENANT, cr_id=cr_exec, halt_info={"level": "K1"})
        self.assertFalse(
            ks_store.clear_cr_halt(repo, tenant_id="d1000000-0000-4000-8000-00000000000b", cr_id=cr_exec)
        )
        self.assertIn("kill_switch_halt", cr_store.rows[(PLATFORM_TENANT, cr_exec)]["meta_response"])
        self.assertTrue(ks_store.clear_cr_halt(repo, tenant_id=PLATFORM_TENANT, cr_id=cr_exec))
        self.assertFalse(ks_store.clear_cr_halt(repo, tenant_id=PLATFORM_TENANT, cr_id=cr_exec))


class TestK5ParentCampaign(unittest.TestCase):
    def _cr_under_campaign(self, repo: InMemoryChangeRequestRepository, cr_store: InMemoryChangeRequestStore,
                           *, object_id: str, object_level: str, source: str, prefix: str) -> str:
        cr_id = make_cr_in_state(
            repo, target_state="SCHEDULED", object_id=object_id, object_level=object_level,
            source=source, key_prefix=prefix,
        )
        cr_store.rows[(PLATFORM_TENANT, cr_id)]["external_campaign_id"] = "cmp_parent"
        return cr_id

    def test_pin_on_parent_campaign_holds_child_agent_crs_only(self) -> None:
        clock, cr_store, repo = _new_world()
        ks_store = InMemoryKillSwitchStore(clock=clock)
        cr_adset = self._cr_under_campaign(repo, cr_store, object_id="adset_c", object_level="adset",
                                           source="agent", prefix="a")
        cr_ad = self._cr_under_campaign(repo, cr_store, object_id="ad_c", object_level="ad",
                                        source="playbook", prefix="b")
        cr_human = self._cr_under_campaign(repo, cr_store, object_id="adset_h", object_level="adset",
                                           source="human", prefix="h")
        cr_unrelated = make_cr_in_state(repo, target_state="SCHEDULED", object_id="adset_u", key_prefix="u")

        act = activate_kill_switch(
            ks_store, tenant_id=PLATFORM_TENANT, level="K5", scope_id="cmp_parent", client_id=CLIENT_A,
            actor="buyer", reason="hands off", cr_repo=repo, environ=ENV_ON,
        )
        self.assertCountEqual(act.held_cr_ids, [cr_adset, cr_ad])
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_human)]["status"], "SCHEDULED")
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_unrelated)]["status"], "SCHEDULED")

        dec = evaluate_kill_switches(
            {"tenant_id": PLATFORM_TENANT, "client_id": CLIENT_A, "object_id": "adset_new",
             "campaign_id": "cmp_parent", "source": "agent"},
            store=ks_store, environ=ENV_ON,
        )
        self.assertTrue(dec.blocked)
        self.assertEqual((dec.level, dec.reason_code), ("K5", E_KILL_SWITCH))
        human = evaluate_kill_switches(
            {"tenant_id": PLATFORM_TENANT, "client_id": CLIENT_A, "object_id": "adset_new",
             "campaign_id": "cmp_parent", "source": "human"},
            store=ks_store, environ=ENV_ON,
        )
        self.assertFalse(human.blocked)

        scored = simulate_policy(
            {"code": "budget_increase", "pct": 10, "currency": "VND", "object_id": "adset_new"},
            valid_policy_context(tenant_id=PLATFORM_TENANT, client_id=CLIENT_A, campaign_id="cmp_parent",
                                 source="agent", kill_switch_store=ks_store, environ=ENV_ON),
        )
        self.assertEqual(scored["decision_code"], "DENY(KILL_SWITCH)")

        out = deactivate_kill_switch(
            ks_store, tenant_id=PLATFORM_TENANT, level="K5", scope_id="cmp_parent", client_id=CLIENT_A,
            actor="buyer", reason="done", cr_repo=repo, resume=True,
            policy_context=valid_policy_context(), environ=ENV_ON,
        )
        assert out.resume is not None
        self.assertCountEqual(out.resume.scheduled_cr_ids, [cr_adset, cr_ad])

    def test_fallback_campaign_equal_to_object_is_not_a_parent(self) -> None:
        clock, cr_store, repo = _new_world()
        ks_store = InMemoryKillSwitchStore(clock=clock)
        cr_id = make_cr_in_state(repo, target_state="SCHEDULED", object_id="adset_self", key_prefix="z")
        self.assertEqual(cr_store.rows[(PLATFORM_TENANT, cr_id)]["external_campaign_id"], "adset_self")
        act = activate_kill_switch(
            ks_store, tenant_id=PLATFORM_TENANT, level="K5", scope_id="cmp_other", client_id=CLIENT_A,
            actor="buyer", reason="x", cr_repo=repo, environ=ENV_ON,
        )
        self.assertEqual(act.held_cr_ids, ())


class FakeCursor:
    def __init__(self, rows: list[tuple[Any, ...]]) -> None:
        self.rows = rows
        self.sql: list[str] = []

    def __enter__(self) -> "FakeCursor":
        return self

    def __exit__(self, *exc: Any) -> None:
        return None

    def execute(self, sql: str, params: Any = None) -> None:
        self.sql.append(sql)

    def fetchall(self) -> list[tuple[Any, ...]]:
        return self.rows


class FakeConn:
    def __init__(self, rows: list[tuple[Any, ...]]) -> None:
        self.cur = FakeCursor(rows)

    def cursor(self) -> FakeCursor:
        return self.cur


class TestVerifyK0FunctionOwner(unittest.TestCase):
    def test_owner_rules(self) -> None:
        self.assertEqual(
            verify_k0_function_owner(FakeConn([("postgres", True, False)])),
            K0FunctionOwnerCheck(True, "postgres", True, False, None),
        )
        self.assertTrue(verify_k0_function_owner(FakeConn([("svc", False, True)])).ok)
        bad = verify_k0_function_owner(FakeConn([("table_owner", False, False)]))
        self.assertFalse(bad.ok)
        self.assertEqual(bad.reason, "owner_bound_by_force_rls")
        missing = verify_k0_function_owner(FakeConn([]))
        self.assertEqual((missing.ok, missing.reason), (False, "function_missing"))

    def test_query_is_read_only(self) -> None:
        conn = FakeConn([("postgres", True, False)])
        verify_k0_function_owner(conn)
        joined = " ".join(conn.cur.sql).upper()
        self.assertIn("PG_PROC", joined)
        for verb in ("ALTER", "UPDATE", "INSERT", "GRANT", "OWNER TO"):
            self.assertNotIn(verb, joined)


class TestWriteMockEditGap(unittest.TestCase):
    def _mock(self, **kwargs: Any) -> tuple[MockClock, MetaWriteMock]:
        clock = MockClock(datetime(2026, 12, 19, 10, 0, tzinfo=timezone.utc))
        mock = MetaWriteMock(clock=clock, kill_k0=lambda: False, **kwargs)
        mock.seed("adset_1", "act_1", daily_budget=100, name="a")
        return clock, mock

    def _req(self, key: str, value: Any, field: str = "daily_budget") -> MetaWriteRequest:
        return MetaWriteRequest(meta_call_key=key, ad_account_id="act_1", object_id="adset_1", field=field, value=value)

    def test_default_mock_keeps_hourly_budget_limit_and_no_edit_gap(self) -> None:
        _, mock = self._mock()
        for i in range(4):
            self.assertTrue(mock.write(self._req(f"k{i}", 100 + i)).ok)
        fifth = mock.write(self._req("k4", 200))
        self.assertEqual((fifth.error, fifth.code, fifth.subcode), (E_BUDGET_CHANGE_LIMIT, 613, 4841018))

    def test_opt_in_edit_gap_returns_spec_code(self) -> None:
        clock, mock = self._mock(edit_gap_seconds=30)
        self.assertTrue(mock.write(self._req("k1", 110)).ok)
        clock.advance(seconds=10)
        too_soon = mock.write(self._req("k2", "b", field="name"))
        self.assertEqual((too_soon.error, too_soon.code, too_soon.subcode), (E_EDIT_TOO_SOON, 613, 4841018))
        self.assertEqual(too_soon.retry_after, datetime(2026, 12, 19, 10, 0, 30, tzinfo=timezone.utc))
        clock.advance(seconds=20)
        self.assertTrue(mock.write(self._req("k3", "b", field="name")).ok)


if __name__ == "__main__":
    unittest.main()
