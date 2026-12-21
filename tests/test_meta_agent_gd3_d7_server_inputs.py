"""GĐ3 D7 part A: policy action / context / params built on the server from the CR (review D6 #1), the server clock
for the create stage (Q3, review D6 #3), merge-only meta_response (review D6 #2). In memory, no DB, no network."""
from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone
from typing import Any
from unittest import mock as umock

from ptt_meta import meta_policy
from ptt_meta.change_requests import ChangeItem, ChangeRequestError, run_policy_check
from ptt_meta.cr_approvals import approve_change_request, edit_and_approve_change_request
from ptt_meta.cr_server_inputs import (
    FORBIDDEN_FACT_KEYS,
    ExecutorDisabled,
    build_policy_action,
    build_policy_context,
    caller_action_audit,
    conditions_clearly_worse,
    item_expected,
    item_target,
    merge_meta_response,
    normalize_value,
    run_policy_check_server,
    scrub,
    unwrap,
    write_field,
)
from tests.meta_agent_gd3_d7_support import ACT, CLIENT, D6_ENV, DAY, HCM, LA, TENANT, D7Base, fresh

DEC = {"code": "budget_decrease", "pct": 5, "currency": "VND", "object_id": "as-1"}
NIGHT_HCM = datetime(2026, 12, 18, 20, 0, tzinfo=timezone.utc)  # 03:00 in Ho Chi Minh, 12:00 in Los Angeles


def row(**kw: Any) -> dict[str, Any]:
    base = {"id": "cr-1", "tenant_id": TENANT, "client_id": CLIENT, "source": "agent", "action": "set_daily_budget",
            "object_level": "adset", "external_object_id": "as-1", "external_account_id": ACT,
            "external_campaign_id": "cmp-1", "currency": "VND", "account_timezone": HCM,
            "old_value": {"value": 100}, "new_value": {"value": 120}, "precondition": None, "diff": None}
    base.update(kw)
    return base


def item(old: Any = 100, new: Any = 120, oid: str = "as-1") -> dict[str, Any]:
    return {"object_id": oid, "old_value": old, "new_value": new}


class TestValues(unittest.TestCase):
    def test_unwrap_and_normalize(self) -> None:
        self.assertEqual(unwrap({"value": 5}), 5)
        self.assertEqual(unwrap({"daily_budget": 7}, "daily_budget"), 7)
        self.assertEqual(unwrap({"a": 1, "b": 2}), {"a": 1, "b": 2})
        self.assertEqual(unwrap(3), 3)
        self.assertEqual(normalize_value("daily_budget", 100.0), 100)
        self.assertEqual(normalize_value("lifetime_budget", 2.5), 2.5)
        self.assertEqual(normalize_value("status", "pause"), "PAUSED")
        self.assertEqual(normalize_value("status", "active"), "ACTIVE")
        self.assertEqual(normalize_value("status", "PAUSED"), "PAUSED")
        self.assertEqual(normalize_value("name", " A "), " A ")

    def test_write_field(self) -> None:
        for action, field in (("decrease_budget", "daily_budget"), ("budget", "daily_budget"),
                              ("lifetime_budget", "lifetime_budget"), ("pause_adset", "status"), ("resume", "status"),
                              ("rename", "name"), ("url_tags", "url_tags")):
            self.assertEqual(write_field(row(action=action)), field)
        self.assertEqual(write_field(row(action="budget", diff={"field": "lifetime_budget"})), "lifetime_budget")
        self.assertEqual(write_field(row(action="budget", diff={"field": "spend_cap"})), "daily_budget")
        with self.assertRaises(ChangeRequestError) as caught:
            write_field(row(action="create_lookalike"))
        self.assertEqual(caught.exception.code, "write_field_unknown")

    def test_expected_value_formats(self) -> None:
        # D2 recommendation: precondition = action.old (scalar); direct callers: {"daily_budget": X}.
        self.assertEqual(item_expected(row(precondition=100000), item(), "daily_budget", single=True), (100000, "precondition"))
        self.assertEqual(item_expected(row(precondition={"daily_budget": 9}), item(), "daily_budget", single=True),
                         (9, "precondition"))
        self.assertEqual(item_expected(row(precondition={"value": 8}), item(), "daily_budget", single=True), (8, "precondition"))
        self.assertEqual(item_expected(row(), item(old=100), "daily_budget", single=True), (100, "old_value"))
        self.assertEqual(item_expected(row(precondition=5), item(old=100), "daily_budget", single=False), (100, "old_value"))
        self.assertEqual(item_expected(row(precondition={"x": 1}), item(old=None), "daily_budget", single=True), (None, None))
        self.assertEqual(item_expected(row(action="pause_adset"), item("active", "pause"), "status", single=True),
                         ("ACTIVE", "old_value"))

    def test_target_value_with_edit(self) -> None:
        self.assertEqual(item_target(row(), item(new=120), "daily_budget"), 120)
        self.assertEqual(item_target(row(), item(new=120), "daily_budget", {"new_value": 110}), 110)
        self.assertEqual(item_target(row(), item(new=120, oid="as-2"), "daily_budget", {"items": {"as-2": 90}}, single=False), 90)
        self.assertEqual(item_target(row(), {"object_id": "as-1", "new_value": None}, "daily_budget"), 120)


class TestBuildAction(unittest.TestCase):
    def test_codes_from_the_stored_action(self) -> None:
        cases = [
            (row(), [item(100, 120)], "budget_increase"),
            (row(), [item(100, 80)], "budget_decrease"),
            (row(action="budget"), [item(100, 100)], "budget_increase"),
            (row(action="lifetime_budget"), [item(1000, 900)], "budget_decrease"),
            (row(action="increase_budget"), [item(100, 90)], "budget_increase"),
            (row(action="decrease_budget"), [item(100, 95)], "budget_decrease"),
            (row(action="pause_adset"), [item("ACTIVE", "PAUSED")], "pause_adset"),
            (row(action="pause_ad", object_level="ad"), [item("ACTIVE", "PAUSED")], "pause_ad"),
            (row(action="pause_campaign", object_level="campaign"), [item("ACTIVE", "PAUSED")], "pause_campaign_protective"),
            (row(action="resume"), [item("PAUSED", "ACTIVE")], "activate"),
            (row(action="status"), [item("PAUSED", "active")], "activate"),
            (row(action="status", object_level="ad"), [item("ACTIVE", "pause")], "pause_ad"),
            (row(action="rename"), [item("A", "B")], "rename"),
            (row(action="url_tags"), [item("", "utm=1")], "url_tags"),
            (row(action="create_lookalike"), [item()], "create_lookalike"),
        ]
        for cr_row, items, code in cases:
            with self.subTest(action=cr_row["action"], items=items):
                self.assertEqual(build_policy_action(cr_row, items)["code"], code)

    def test_pct_currency_playbook_rollback(self) -> None:
        action = build_policy_action(row(diff={"playbook_code": "PB-02"}), [item(100, 120)])
        self.assertEqual(action, {"code": "budget_increase", "object_id": "as-1", "pct": 20.0, "currency": "VND",
                                  "playbook_code": "PB-02"})
        self.assertEqual(build_policy_action(row(precondition=200), [item(100, 150)])["pct"], 25.0)
        self.assertTrue(build_policy_action(row(source="rollback"), [item()])["rollback"])
        self.assertNotIn("currency", build_policy_action(row(currency=None), [item()]))
        self.assertNotIn("pct", build_policy_action(row(action="rename"), [item("A", "B")]))
        self.assertEqual(build_policy_action(row(action="resume", diff={"daily_budget": 9}), [item("PAUSED", "ACTIVE")])
                         ["daily_budget"], 9)

    def test_edit_is_applied(self) -> None:
        self.assertEqual(build_policy_action(row(), [item(100, 120)], edits={"new_value": 90})["code"], "budget_decrease")
        self.assertEqual(build_policy_action(row(), [item(100, 120)], edits={"new_value": 110})["pct"], 10.0)

    def test_caller_action_audit(self) -> None:
        server = build_policy_action(row(), [item()])
        self.assertIsNone(caller_action_audit(dict(server), server))
        self.assertIsNone(caller_action_audit(None, server))
        self.assertEqual(caller_action_audit(DEC, server), {"caller_action_ignored": DEC, "server_action": server})

    def test_conditions_clearly_worse_has_no_rule_yet(self) -> None:
        self.assertFalse(conditions_clearly_worse(row(), {"roas_drop_pct": 99}))


class TestBuildContext(unittest.TestCase):
    def test_identity_time_and_stores_come_from_the_server(self) -> None:
        forged = fresh(tenant_id="evil", client_id="evil", source="human", ad_account_id="act_x", object_id="x",
                       object_ids=["x"], campaign_id="c", playbook_code="PB-01", kill_switch_store="fake",
                       breaker_store="fake", write_gate="fake", policy_store="fake", environ={}, stage="simulate",
                       local_time="12:00", now="2020-01-01T00:00:00Z", account_timezone=LA)
        gate = object()
        ctx, audit = build_policy_context(row(diff={"playbook_code": "PB-02"}), [item(), item(oid="as-2")],
                                          fresh_facts=forged, stores={"write_gate": gate}, now=DAY, environ={"A": "1"})
        self.assertEqual((ctx["tenant_id"], ctx["client_id"], ctx["source"], ctx["ad_account_id"]), (TENANT, CLIENT, "agent", ACT))
        self.assertEqual((ctx["object_id"], ctx["object_ids"], ctx["campaign_id"], ctx["playbook_code"]),
                         ("as-1", ["as-1", "as-2"], "cmp-1", "PB-02"))
        self.assertIs(ctx["write_gate"], gate)
        self.assertNotIn("kill_switch_store", ctx)
        self.assertNotIn("policy_store", ctx)
        self.assertNotIn("local_time", ctx)
        self.assertNotIn("stage", ctx)
        self.assertEqual((ctx["now"], ctx["account_timezone"], ctx["environ"]), (DAY, HCM, {"A": "1"}))
        self.assertEqual(ctx["data_age_minutes"], 10)
        self.assertEqual(audit["dropped_keys"], ["account_timezone", "local_time", "now"])
        self.assertEqual(set(audit["dropped_fact_keys"]), set(forged) & FORBIDDEN_FACT_KEYS)


class TestMerge(D7Base):
    def test_merge_keeps_edits_and_halt_and_scrubs_tokens(self) -> None:
        cr = self.create([ChangeItem("adset", "as-1", 100, 95)])
        self.row(cr)["meta_response"] = {"cr_edits": [{"void_approval_ids": ["a"]}], "kill_switch_halt": {"level": "K1"}}
        with self.repo.unit(TENANT) as unit:
            merge_meta_response(unit, cr, {"execution": {"x": 1, "access_token": "t", "nested": {"app_secret": "s", "k": 2}}})
            merge_meta_response(unit, cr, {"execution": {"x": 2}})
        meta = self.row(cr)["meta_response"]
        self.assertEqual(meta["cr_edits"], [{"void_approval_ids": ["a"]}])
        self.assertEqual(meta["kill_switch_halt"], {"level": "K1"})
        self.assertEqual(meta["execution"], {"x": 2})
        with self.repo.unit(TENANT) as unit:
            for patch in ({"cr_edits": []}, {"kill_switch_halt": None}, {}):
                with self.subTest(patch=patch), self.assertRaises(ValueError):
                    merge_meta_response(unit, cr, patch)
        self.assertEqual(scrub({"a": [{"Authorization": "x", "b": 1}], "token_x": 1}), {"a": [{"b": 1}]})


class TestApproveUsesServerAction(D7Base):
    """Review D6 #1: with the D7 flag on, the caller's action never decides the approve-stage policy."""

    def pending(self, items: list[ChangeItem], action: str, **kw: Any) -> str:
        cr = self.create(items, action=action, **kw)
        self.walk(cr, "POLICY_CHECK", "PENDING_APPROVAL")
        return cr

    def capture(self) -> tuple[list[dict[str, Any]], Any]:
        seen: list[dict[str, Any]] = []
        real = meta_policy.evaluate_policy

        def spy(action: Any, *args: Any, **kw: Any) -> Any:
            seen.append({"action": dict(action), "stage": kw.get("stage"), "ctx": dict(args[0]) if args else {}})
            return real(action, *args, **kw)

        return seen, umock.patch.object(meta_policy, "evaluate_policy", spy)

    def test_increase_cr_with_a_decrease_action_is_checked_as_an_increase(self) -> None:
        cr = self.pending([ChangeItem("adset", "as-1", 100, 120)], "increase_budget")
        seen, patch = self.capture()
        with patch:
            out = approve_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="m1", action=DEC, context=fresh(),
                                         params={"forged": True}, environ=self.env, now=DAY, stores={"write_gate": self.gate})
        self.assertEqual(seen[0]["action"]["code"], "budget_increase")
        self.assertEqual(seen[0]["action"]["pct"], 20.0)
        self.assertEqual(out.context_audit["caller_action_ignored"], DEC)
        self.assertEqual(out.context_audit["server_action"]["code"], "budget_increase")
        self.assertTrue(out.context_audit["caller_params_ignored"])
        self.assertEqual(self.store.evaluations[-1]["stage"], "approve")

    def test_edit_and_approve_checks_the_edited_value(self) -> None:
        cr = self.pending([ChangeItem("adset", "as-1", 100, 95)], "set_daily_budget")
        seen, patch = self.capture()
        with patch:
            edit_and_approve_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="m1", edits={"new_value": 130},
                                            action=DEC, context=fresh(), environ=self.env, now=DAY,
                                            stores={"write_gate": self.gate})
        self.assertEqual((seen[0]["action"]["code"], seen[0]["action"]["pct"]), ("budget_increase", 30.0))

    def test_forged_context_keys_are_dropped(self) -> None:
        cr = self.pending([ChangeItem("adset", "as-1", 100, 95)], "decrease_budget")
        seen, patch = self.capture()
        with patch:
            out = approve_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="m1", action=DEC,
                                         context=fresh(object_id="other", write_gate="fake", local_time="12:00"),
                                         environ=self.env, now=DAY)
        ctx = seen[0]["ctx"]
        self.assertEqual(ctx["object_id"], "as-1")
        self.assertNotIn("write_gate", ctx)
        self.assertNotIn("local_time", ctx)
        self.assertEqual(out.context_audit["dropped_fact_keys"], ["object_id", "write_gate"])

    def test_d7_flag_off_still_ignores_the_caller_action(self) -> None:
        cr = self.pending([ChangeItem("adset", "as-1", 100, 120)], "increase_budget")
        seen, patch = self.capture()
        with patch:
            out = approve_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="m1", action=DEC, context=fresh(),
                                         params={"forged": True}, environ=D6_ENV, now=DAY)
        self.assertEqual((seen[0]["action"]["code"], seen[0]["action"]["pct"]), ("budget_increase", 20.0))
        self.assertEqual(out.context_audit["caller_action_ignored"], DEC)
        self.assertTrue(out.context_audit["caller_params_ignored"])


class TestCreateStageServerTime(D7Base):
    """Q3: the create stage runs on server time + CR timezone through run_policy_check_server (D7 flag only)."""

    def check(self, tz: str, key: str, *, facts: dict[str, Any] | None = None, now: datetime = NIGHT_HCM) -> Any:
        cr = self.create([ChangeItem("adset", f"as-{key}", 100, 95)], key=key, tz=tz)
        self.mock.seed(f"as-{key}", ACT, daily_budget=100)
        return run_policy_check_server(self.repo, tenant_id=TENANT, cr_id=cr, fresh_facts=facts or fresh(),
                                       stores={"write_gate": self.gate}, environ=self.env, now=now)

    def test_needs_the_d7_flag(self) -> None:
        cr = self.create([ChangeItem("adset", "as-1", 100, 95)])
        with self.assertRaises(ExecutorDisabled):
            run_policy_check_server(self.repo, tenant_id=TENANT, cr_id=cr, environ=D6_ENV, now=DAY)
        self.assertEqual(self.row(cr)["status"], "DRAFT")

    def test_forged_local_time_does_not_escape_the_blackout(self) -> None:
        out = self.check(HCM, "a", facts=fresh(local_time="12:00", account_timezone=LA))
        self.assertIn(";ON_HOLD", out.decision_code)
        reasons = self.store.evaluations[-1]["checks"]
        self.assertIn("E_BLACKOUT", reasons)

    def test_same_instant_two_timezones(self) -> None:
        self.assertIn(";ON_HOLD", self.check(HCM, "hcm").decision_code)  # 03:00
        self.assertNotIn("ON_HOLD", self.check(LA, "la").decision_code)  # 12:00

    def test_action_comes_from_the_cr(self) -> None:
        cr = self.create([ChangeItem("adset", "as-9", 100, 130)], action="set_daily_budget", key="z")
        with umock.patch.object(meta_policy, "evaluate_policy", wraps=meta_policy.evaluate_policy) as spy:
            run_policy_check_server(self.repo, tenant_id=TENANT, cr_id=cr, fresh_facts=fresh(),
                                    stores={"write_gate": self.gate}, environ=self.env, now=DAY)
        self.assertEqual(spy.call_args[0][0]["code"], "budget_increase")
        self.assertEqual(spy.call_args[0][0]["pct"], 30.0)

    def test_run_policy_check_itself_is_unchanged(self) -> None:
        cr = self.create([ChangeItem("adset", "as-1", 100, 95)])
        out = run_policy_check(self.repo, tenant_id=TENANT, cr_id=cr, action=DEC,
                               context=fresh(local_time="12:00", account_timezone=HCM, tenant_id=TENANT,
                                             ad_account_id=ACT, write_gate=self.gate),
                               environ=self.env, now=NIGHT_HCM)
        self.assertNotIn("ON_HOLD", out.decision_code)  # D5: a caller-supplied local_time still wins here
        self.assertEqual(out.states[-1], "PENDING_APPROVAL")


if __name__ == "__main__":
    unittest.main()
