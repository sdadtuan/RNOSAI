"""GĐ3 D4: Policy Engine step 2 (WRITE_BREAKER) and step 10 (WRITE_QUOTA) behind their own flags."""
from __future__ import annotations

import json
import unittest
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ptt_meta.circuit_breakers import FLAG as CB_FLAG, InMemoryCircuitBreakerStore, open_breaker
from ptt_meta.meta_policy import simulate_policy
from ptt_meta.meta_write_mock import FakeClock as MockClock, MetaWriteMock
from ptt_meta.write_gateway import FLAG as WG_FLAG, WriteQuotaGate, WriteRequest
from tests.test_meta_agent_gd3_d4_breakers import ExplodingBreakerStore
from tests.test_meta_agent_gd3_d3_kill_switches import valid_policy_context

SNAPSHOT = Path(__file__).parent / "fixtures" / "gd3_d4_policy_snapshot_d3.json"
TENANT = "d1000000-0000-4000-8000-00000000000a"
OLD_STEP2 = {"step": 2, "rule_id": "WRITE_BREAKER", "result": "WARN",
             "explanation": "Circuit breaker ghi chưa triển khai (GĐ3)."}
OLD_STEP10 = {"step": 10, "rule_id": "WRITE_QUOTA", "result": "WARN",
              "explanation": "Quota ghi Meta chưa triển khai (GĐ3)."}
INC = {"code": "budget_increase", "pct": 10, "currency": "VND"}


def step(result: dict[str, Any], n: int) -> dict[str, Any]:
    return next(c for c in result["checks"] if c["step"] == n)


def ctx(**kw: Any) -> dict[str, Any]:
    return valid_policy_context(tenant_id=TENANT, ad_account_id="act_1", object_id="adset_1", **kw)


class TestFlagsOffSnapshot(unittest.TestCase):
    def test_output_matches_d3_snapshot_byte_for_byte(self) -> None:
        cases = json.loads(SNAPSHOT.read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(cases), 8)
        for case in cases:
            got = simulate_policy(dict(case["action"]), dict(case["context"]))
            self.assertEqual(
                json.dumps(got, ensure_ascii=False, sort_keys=True),
                json.dumps(case["result"], ensure_ascii=False, sort_keys=True),
                case["action"],
            )

    def test_each_flag_alone_leaves_the_other_step_untouched(self) -> None:
        only_cb = simulate_policy(INC, ctx(environ={CB_FLAG: "1"}, breaker_store=InMemoryCircuitBreakerStore()))
        self.assertEqual(step(only_cb, 10), OLD_STEP10)
        self.assertEqual(step(only_cb, 2)["result"], "PASS")

        clock = MockClock(datetime(2026, 12, 19, 10, tzinfo=timezone.utc))
        gate = WriteQuotaGate(mock=MetaWriteMock(clock=clock, kill_k0=lambda: False), clock=clock,
                              environ={WG_FLAG: "1", "PTT_META_GATEWAY_QUOTA_POINTS": "60"})
        only_wg = simulate_policy(INC, ctx(environ={WG_FLAG: "1", "PTT_META_GATEWAY_QUOTA_POINTS": "60"},
                                           write_gate=gate))
        self.assertEqual(step(only_wg, 2), OLD_STEP2)
        self.assertEqual(step(only_wg, 10)["result"], "PASS")
        self.assertEqual(only_wg["decision_code"], "REQUIRE_APPROVAL(R2)")


class TestStepBreaker(unittest.TestCase):
    def setUp(self) -> None:
        self.env = {CB_FLAG: "1"}
        self.store = InMemoryCircuitBreakerStore()

    def test_open_breaker_denies_with_on_hold(self) -> None:
        open_breaker(self.store, tenant_id=TENANT, code="CB-01", scope_id="act_1", reason="auth", environ=self.env)
        res = simulate_policy(INC, ctx(environ=self.env, breaker_store=self.store, stage="pre_execute"))
        s2 = step(res, 2)
        self.assertEqual((s2["result"], s2["breaker_codes"], s2["reason_code"]), ("FAIL", ["CB-01"], "E_BREAKER_OPEN"))
        self.assertEqual(res["decision_code"], "DENY(WRITE_BREAKER);ON_HOLD")

        human_create = simulate_policy(INC, ctx(environ=self.env, breaker_store=self.store, stage="create",
                                                source="human"))
        self.assertEqual(step(human_create, 2)["result"], "WARN")
        self.assertTrue(human_create["on_hold"])
        self.assertNotEqual(human_create["decision"], "DENY")

    def test_spend_breaker_allows_protective_and_cb09_needs_approval_for_human(self) -> None:
        open_breaker(self.store, tenant_id=TENANT, code="CB-10", scope_id="act_1", reason="emq", environ=self.env)
        self.assertEqual(simulate_policy(INC, ctx(environ=self.env, breaker_store=self.store))["decision"], "DENY")
        protective = simulate_policy({"code": "budget_decrease", "pct": 10, "currency": "VND"},
                                     ctx(environ=self.env, breaker_store=self.store))
        self.assertEqual(step(protective, 2)["result"], "PASS")

        store = InMemoryCircuitBreakerStore()
        open_breaker(store, tenant_id=TENANT, code="CB-09", scope_id="adset_1", reason="4 increases",
                     environ=self.env)
        human = simulate_policy(INC, ctx(environ=self.env, breaker_store=store, source="human"))
        self.assertEqual(step(human, 2)["result"], "WARN")
        self.assertTrue(step(human, 2)["require_approval"])
        self.assertEqual(human["decision"], "REQUIRE_APPROVAL")
        agent = simulate_policy(INC, ctx(environ=self.env, breaker_store=store, source="agent"))
        self.assertEqual(agent["decision_code"], "DENY(WRITE_BREAKER);ON_HOLD")

    def test_unreadable_state_fails_closed_without_on_hold(self) -> None:
        res = simulate_policy(INC, ctx(environ=self.env, breaker_store=ExplodingBreakerStore()))
        self.assertEqual(step(res, 2)["reason_code"], "E_BREAKER_STATE_UNKNOWN")
        self.assertEqual(res["decision_code"], "DENY(WRITE_BREAKER)")


class TestStepQuota(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = MockClock(datetime(2026, 12, 19, 10, tzinfo=timezone.utc))
        self.env = {WG_FLAG: "1", "PTT_META_GATEWAY_QUOTA_POINTS": "3"}
        self.mock = MetaWriteMock(clock=self.clock, kill_k0=lambda: False)
        self.mock.seed("adset_1", "act_1", name="a")
        self.gate = WriteQuotaGate(mock=self.mock, clock=self.clock, environ=self.env)

    def test_exhausted_quota_and_edit_gap_queue_instead_of_deny(self) -> None:
        self.assertEqual(step(simulate_policy(INC, ctx(environ=self.env, write_gate=self.gate)), 10)["result"], "PASS")
        self.gate.write(WriteRequest(tenant_id=TENANT, ad_account_id="act_1", object_id="adset_1", field="name",
                                     value="b", meta_call_key="k1"))
        res = simulate_policy(INC, ctx(environ=self.env, write_gate=self.gate))
        s10 = step(res, 10)
        self.assertEqual((s10["result"], s10["reason_code"]), ("WARN", "E_EDIT_TOO_SOON"))
        self.assertTrue(res["on_hold"])
        self.assertNotEqual(res["decision"], "DENY")
        other = simulate_policy(INC, valid_policy_context(environ=self.env, write_gate=self.gate, tenant_id=TENANT,
                                                          ad_account_id="act_1", object_id="adset_2"))
        self.assertEqual(step(other, 10)["reason_code"], "E_QUOTA_EXHAUSTED")
        self.assertIsNotNone(step(other, 10)["retry_at"])

    def test_missing_gate_waits_in_queue(self) -> None:
        res = simulate_policy(INC, ctx(environ=self.env))
        self.assertEqual(step(res, 10)["result"], "WARN")
        self.assertTrue(res["on_hold"])


if __name__ == "__main__":
    unittest.main()
