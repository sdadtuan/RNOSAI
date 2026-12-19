"""GĐ3 D4 unit tests: write side of MetaGateway (quota window, usage headers, 30 s per object,
error classification, backoff/dead-letter, 5-tier priority queue). No network."""
from __future__ import annotations

import socket
import unittest
from datetime import datetime, timedelta, timezone
from typing import Any
from unittest import mock as umock

from ptt_meta import gateway
from ptt_meta.circuit_breakers import FLAG as CB_FLAG, InMemoryCircuitBreakerStore, open_breaker
from ptt_meta.kill_switches import FLAG as KS_FLAG, InMemoryKillSwitchStore, activate_kill_switch
from ptt_meta.meta_write_mock import FakeClock as MockClock, MetaWriteMock
from ptt_meta.write_gateway import (
    E_AUTH,
    E_BREAKER_OPEN,
    E_EDIT_TOO_SOON,
    E_KILL_SWITCH,
    E_META_SERVER,
    E_META_VALIDATION,
    E_QUOTA_EXHAUSTED,
    E_RATE_LIMIT,
    FLAG,
    PRIORITY_APPROVED,
    PRIORITY_BACKFILL,
    PRIORITY_COLD,
    PRIORITY_HOT,
    PRIORITY_PROTECTIVE,
    STATUS_DEAD_LETTER,
    STATUS_REFUSED,
    STATUS_REQUEUED,
    STATUS_SENT,
    STATUS_UNKNOWN,
    TransportResponse,
    WriteGatewayDisabled,
    WriteGatewayError,
    WriteQuotaGate,
    WriteRequest,
    classify_write_error,
    parse_usage_headers,
    priority_for,
    write_via_gateway,
)

TENANT = "d1000000-0000-4000-8000-00000000000a"
T0 = datetime(2026, 12, 19, 10, 0, tzinfo=timezone.utc)
ENV = {FLAG: "1", "PTT_META_GATEWAY_QUOTA_POINTS": "60"}


def make_mock(clock: MockClock) -> MetaWriteMock:
    m = MetaWriteMock(clock=clock, kill_k0=lambda: False)
    m.seed("act_1", "act_1", spend_cap=1000)
    for i in range(10):
        m.seed(f"adset_{i}", "act_1", daily_budget=100, name=f"n{i}", status="ACTIVE")
    return m


_keys = iter(range(10_000))


def req(object_id: str = "adset_1", *, field: str = "name", value: Any = None, **kw: Any) -> WriteRequest:
    n = next(_keys)
    return WriteRequest(
        tenant_id=kw.pop("tenant_id", TENANT),
        ad_account_id=kw.pop("ad_account_id", "act_1"),
        object_id=object_id,
        field=field,
        value=value if value is not None else f"v{n}",
        meta_call_key=kw.pop("meta_call_key", f"key-{n}"),
        **kw,
    )


class NoNetwork(unittest.TestCase):
    def setUp(self) -> None:
        patcher = umock.patch.object(socket.socket, "connect", side_effect=AssertionError("network used"))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.clock = MockClock(T0)
        self.mock = make_mock(self.clock)

    def gate(self, environ: dict[str, str] | None = None, **kw: Any) -> WriteQuotaGate:
        return WriteQuotaGate(mock=kw.pop("mock", self.mock), clock=self.clock,
                              environ=ENV if environ is None else environ, **kw)


class TestFlagAndTransport(NoNetwork):
    def test_flag_off_raises_and_sends_nothing(self) -> None:
        g = self.gate(environ={})
        for call in (lambda: g.write(req()), lambda: g.submit(req()), lambda: g.drain(),
                     lambda: write_via_gateway(req(), gate=g), lambda: g.record_read(TENANT, "act_1")):
            with self.assertRaises(WriteGatewayDisabled):
                call()
        self.assertEqual(self.mock.calls, [])

    def test_no_transport_is_refused_and_no_default_http(self) -> None:
        with self.assertRaises(WriteGatewayError) as err:
            WriteQuotaGate(environ=ENV)
        self.assertEqual(err.exception.code, "write_transport_required")

    def test_k0_env_refuses_before_flag(self) -> None:
        g = self.gate(environ={"PTT_META_AGENT_KILL_K0": "1"})
        out = g.write(req(source="rollback"))
        self.assertEqual((out.status, out.error), (STATUS_REFUSED, E_KILL_SWITCH))
        self.assertEqual(self.mock.calls, [])

    def test_read_graph_unchanged_by_write_flag(self) -> None:
        def transport(url: str) -> tuple[int, dict[str, Any]]:
            return 200, {"data": [1]}

        results = []
        for env in ({}, {FLAG: "1"}):
            gateway.reset_gateway_state()
            gateway.set_clock(lambda: 1000.0)
            with umock.patch.dict("os.environ", {**env, "PTT_META_GATEWAY_QUOTA_POINTS": "2"}, clear=False), \
                    umock.patch("ptt_meta.token_vault.resolve_meta_access_token", return_value="tok"), \
                    umock.patch("ptt_meta.gateway.graph_api_version", return_value="v99.0"):
                outs = [
                    gateway.read_graph(account={"access_tier": "limited"}, ad_account_id="act_r", path="me",
                                       purpose="t", transport=transport)
                    for _ in range(3)
                ]
            results.append([(body, rec.internal_error, rec.points_est, rec.backoff_seconds) for body, rec in outs])
            gateway.set_clock(None)
        gateway.reset_gateway_state()
        self.assertEqual(results[0], results[1])
        self.assertEqual(results[0][2][1], "E_QUOTA_EXHAUSTED")


class TestQuotaWindow(NoNetwork):
    def test_read_1_write_3_refuse_when_over_and_points_expire_after_300s(self) -> None:
        env = {FLAG: "1", "PTT_META_GATEWAY_QUOTA_POINTS": "10"}
        g = self.gate(environ=env)
        g.record_read(TENANT, "act_1")
        for i in range(3):
            self.assertEqual(g.write(req(f"adset_{i}")).status, STATUS_SENT)
            self.clock.advance(seconds=10)
        self.assertEqual(g.ledger.used((TENANT, "act_1"), self.clock()), 10)
        refused = g.write(req("adset_5"))
        self.assertEqual((refused.status, refused.error), (STATUS_REFUSED, E_QUOTA_EXHAUSTED))
        self.assertEqual(refused.retry_at, T0 + timedelta(seconds=300))
        self.assertEqual(len(self.mock.calls), 3)
        other_tenant = g.write(req("adset_6", tenant_id="d1000000-0000-4000-8000-00000000000b"))
        self.assertEqual(other_tenant.status, STATUS_SENT)
        self.clock.advance(seconds=300 - 30 + 1)
        self.assertEqual(g.write(req("adset_5")).status, STATUS_SENT)

    def test_tier_limits_and_unknown_tier(self) -> None:
        self.assertEqual(self.gate(environ={FLAG: "1"}, default_access_tier="limited")
                         .precheck_slot(TENANT, "act_1", None)[3], 60)
        self.assertEqual(self.gate(environ={FLAG: "1"}, default_access_tier="full")
                         .precheck_slot(TENANT, "act_1", None)[3], 9000)
        unknown = self.gate(environ={FLAG: "1"}).write(req())
        self.assertEqual((unknown.error, unknown.quota_limit), (E_QUOTA_EXHAUSTED, None))

    def test_warn_above_70_percent_only_signals(self) -> None:
        events: list[tuple[str, Any]] = []
        g = self.gate(environ={FLAG: "1", "PTT_META_GATEWAY_QUOTA_POINTS": "12"},
                      hook=lambda e, p: events.append((e, p)))
        g.write(req("adset_1"))
        g.write(req("adset_2"))
        self.assertEqual(events, [])
        third = g.write(req("adset_3"))
        self.assertEqual(third.status, STATUS_SENT)
        self.assertTrue(third.quota_warn)
        self.assertEqual(events[0][0], "quota_warn")


class TestUsageHeaders(NoNetwork):
    def test_parser_reads_three_headers_and_ignores_garbage(self) -> None:
        snap = parse_usage_headers({
            "x-app-usage": '{"call_count": 12, "total_cputime": 40, "total_time": 5}',
            "X-Ad-Account-Usage": '{"acc_id_util_pct": 55.5, "reset_time_duration": 0, "ads_api_access_tier": "standard_access"}',
            "X-Business-Use-Case-Usage": '{"123": [{"type": "ads_management", "call_count": 80, "total_cputime": 1, '
                                         '"total_time": 2, "estimated_time_to_regain_access": 2}]}',
        })
        assert snap is not None
        self.assertEqual(snap.util_pct, 80.0)
        self.assertEqual(snap.regain_seconds, 120)
        self.assertEqual(snap.access_tier, "standard_access")
        self.assertEqual(set(snap.sources), {"x-app-usage", "x-ad-account-usage", "x-business-use-case-usage"})
        for bad in (None, {}, {"X-App-Usage": "not json"}, {"X-App-Usage": "[1,2]"},
                    {"X-Ad-Account-Usage": '{"acc_id_util_pct": "high"}'},
                    {"X-Business-Use-Case-Usage": '{"1": "x"}'}, {"X-App-Usage": '{"call_count": -5}'}):
            self.assertIsNone(parse_usage_headers(bad), bad)

    def test_headers_calibrate_ledger_upwards_and_block(self) -> None:
        def transport(r: WriteRequest) -> TransportResponse:
            return TransportResponse(200, {"success": True}, {"X-Ad-Account-Usage": '{"acc_id_util_pct": 50}'})

        g = WriteQuotaGate(transport=transport, clock=self.clock, environ=ENV)
        self.assertEqual(g.write(req()).status, STATUS_SENT)
        self.assertEqual(g.ledger.used((TENANT, "act_1"), self.clock()), 30)
        g.observe_headers(TENANT, "act_1", {"X-Ad-Account-Usage": '{"acc_id_util_pct": 10}'})
        self.assertEqual(g.ledger.used((TENANT, "act_1"), self.clock()), 30)
        g.observe_headers(TENANT, "act_1", {"X-Business-Use-Case-Usage":
                                            '{"1": [{"estimated_time_to_regain_access": 5}]}'})
        err, retry, _, _ = g.precheck_slot(TENANT, "act_1", "adset_9")
        self.assertEqual((err, retry), (E_QUOTA_EXHAUSTED, T0 + timedelta(minutes=5)))
        g.observe_headers(TENANT, "act_1", {"X-App-Usage": "{broken"})


class TestEditGap(NoNetwork):
    def test_second_write_within_30s_waits_even_for_rollback_and_protective(self) -> None:
        g = self.gate()
        self.assertEqual(g.write(req("adset_1")).status, STATUS_SENT)
        self.clock.advance(seconds=10)
        for extra in ({"source": "rollback"}, {"is_protective": True, "action": "pause_adset"}, {}):
            out = g.write(req("adset_1", **extra))
            self.assertEqual((out.status, out.error), (STATUS_REFUSED, E_EDIT_TOO_SOON), extra)
            self.assertEqual(out.retry_at, T0 + timedelta(seconds=30))
        self.assertEqual(g.write(req("adset_2")).status, STATUS_SENT)
        self.clock.advance(seconds=20)
        self.assertEqual(g.write(req("adset_1", source="rollback")).status, STATUS_SENT)
        self.assertEqual(len(self.mock.calls), 3)


class TestClassification(NoNetwork):
    def test_codes(self) -> None:
        self.assertEqual(classify_write_error(80004), E_RATE_LIMIT)
        self.assertEqual(classify_write_error(4, 1504022), E_RATE_LIMIT)
        self.assertEqual(classify_write_error(613, 4841018), E_EDIT_TOO_SOON)
        self.assertEqual(classify_write_error("613", None), E_RATE_LIMIT)
        self.assertEqual(classify_write_error(190), E_AUTH)
        self.assertEqual(classify_write_error(102), E_AUTH)
        self.assertEqual(classify_write_error(100), E_META_VALIDATION)
        self.assertEqual(classify_write_error(None, status=503), E_META_SERVER)
        self.assertEqual(classify_write_error(None, timeout=True), "E_TIMEOUT")
        self.assertIsNone(classify_write_error(None, status=200))

    def test_mock_faults_map_to_spec_codes(self) -> None:
        for fault, expected in (
            ("613/4841018", E_EDIT_TOO_SOON), ("80004", E_RATE_LIMIT), ("4", E_RATE_LIMIT), ("E_AUTH", E_AUTH)
        ):
            m = make_mock(self.clock)
            m.inject_fault(fault)
            out = self.gate(mock=m).write(req("adset_1"))
            self.assertEqual(out.error, expected, fault)
        g = self.gate()
        self.mock.inject_fault("80004")
        g.write(req("adset_1"))
        after = g.write(req("adset_2"))
        self.assertEqual((after.status, after.error), (STATUS_REFUSED, E_QUOTA_EXHAUSTED))

    def test_timeout_is_unknown_not_retried(self) -> None:
        g = self.gate()
        self.mock.inject_fault("timeout", applied=True)
        g.submit(req("adset_1"))
        (_, out), = g.drain()
        self.assertEqual((out.status, out.error), (STATUS_UNKNOWN, "E_TIMEOUT"))
        self.assertTrue(out.detail["verify_required"])
        self.assertEqual(g.pending(), [])
        self.clock.advance(seconds=10)
        self.assertEqual(g.write(req("adset_1")).error, E_EDIT_TOO_SOON)

    def test_transport_timeout_exception_and_5xx(self) -> None:
        def boom(r: WriteRequest) -> Any:
            raise TimeoutError()

        self.assertEqual(WriteQuotaGate(transport=boom, clock=self.clock, environ=ENV).write(req()).status,
                         STATUS_UNKNOWN)
        five = WriteQuotaGate(transport=lambda r: TransportResponse(502, {}), clock=self.clock, environ=ENV)
        self.assertEqual(five.write(req()).error, E_META_SERVER)


class TestBackoffAndQueue(NoNetwork):
    def test_rate_limit_backoff_then_dead_letter_after_max_attempts(self) -> None:
        events: list[str] = []
        g = self.gate(environ={**ENV, "PTT_META_GATEWAY_QUOTA_POINTS": "9000"}, max_attempts=3,
                      default_access_tier="full", hook=lambda e, p: events.append(e))
        self.mock.inject_fault("80004", times=10)
        g.submit(req("adset_1"))
        first = g.drain()
        self.assertEqual(first[0][1].status, STATUS_REQUEUED)
        self.assertEqual(first[0][1].retry_at, T0 + timedelta(seconds=60))
        self.assertEqual(g.drain(), [])
        self.clock.advance(seconds=60)
        self.assertEqual(g.drain()[0][1].status, STATUS_REQUEUED)
        self.clock.advance(seconds=60)
        last = g.drain()
        self.assertEqual(last[0][1].status, STATUS_DEAD_LETTER)
        self.assertEqual(len(g.dead_letters), 1)
        self.assertIn("dead_letter", events)
        self.assertEqual(len(self.mock.calls), 3)

    def test_five_tiers_in_order_fifo_within_tier_and_higher_first_when_quota_short(self) -> None:
        g = self.gate(environ={FLAG: "1", "PTT_META_GATEWAY_QUOTA_POINTS": "12"})
        order = [
            ("backfill", PRIORITY_BACKFILL), ("cold", PRIORITY_COLD), ("approved-1", PRIORITY_APPROVED),
            ("hot", PRIORITY_HOT), ("approved-2", PRIORITY_APPROVED), ("protect", PRIORITY_PROTECTIVE),
        ]
        for i, (name, prio) in enumerate(order):
            g.submit(req(f"adset_{i}", meta_call_key=name, priority=prio))
        out = g.drain()
        self.assertEqual(
            [r.meta_call_key for r, _ in out], ["protect", "hot", "approved-1", "approved-2", "cold", "backfill"]
        )
        self.assertEqual([o.status for _, o in out], [STATUS_SENT] * 4 + [STATUS_REQUEUED] * 2)
        self.assertEqual([p[1] for p in g.pending()], ["cold", "backfill"])
        self.assertEqual(priority_for(source="rollback", is_protective=False), PRIORITY_PROTECTIVE)
        self.assertEqual(priority_for(source="agent", is_protective=True), PRIORITY_PROTECTIVE)
        self.assertEqual(priority_for(source="agent", is_protective=False, default=PRIORITY_HOT), PRIORITY_HOT)
        with self.assertRaises(WriteGatewayError):
            g.submit(req(priority=9))


class TestKillSwitchAndBreakers(NoNetwork):
    def test_auth_error_opens_cb01_when_breakers_on(self) -> None:
        store = InMemoryCircuitBreakerStore(clock=self.clock)
        events: list[str] = []
        env = {**ENV, CB_FLAG: "1"}
        g = self.gate(environ=env, breaker_store=store, hook=lambda e, p: events.append(e))
        self.mock.inject_fault("E_AUTH")
        out = g.write(req("adset_1"))
        self.assertEqual(out.error, E_AUTH)
        self.assertEqual(out.breakers_opened, ("CB-01",))
        self.assertIn("admin_alert", events)
        blocked = g.write(req("adset_2", action="pause_adset", is_protective=True))
        self.assertEqual((blocked.status, blocked.error), (STATUS_REFUSED, E_BREAKER_OPEN))
        self.assertTrue(blocked.detail["on_hold"])

        quiet = self.gate(environ=ENV, mock=make_mock(self.clock), breaker_store=InMemoryCircuitBreakerStore())
        quiet._mock.inject_fault("E_AUTH")
        self.assertEqual(quiet.write(req("adset_1")).breakers_opened, ())

    def test_breaker_spend_only_lets_protective_through(self) -> None:
        store = InMemoryCircuitBreakerStore(clock=self.clock)
        env = {**ENV, CB_FLAG: "1"}
        open_breaker(store, tenant_id=TENANT, code="CB-10", scope_id="act_1", reason="emq", environ=env)
        g = self.gate(environ=env, breaker_store=store)
        self.assertEqual(g.write(req("adset_1", field="daily_budget", value=120, action="budget_increase")).error,
                         E_BREAKER_OPEN)
        self.assertEqual(g.write(req("adset_2", field="daily_budget", value=80, action="budget_decrease")).status,
                         STATUS_SENT)

    def test_global_kill_switch_blocks_rollback_too(self) -> None:
        ks = InMemoryKillSwitchStore()
        env = {**ENV, KS_FLAG: "1"}
        activate_kill_switch(ks, tenant_id=TENANT, level="K1", actor="admin", reason="stop", environ=env)
        g = self.gate(environ=env, kill_switch_store=ks)
        out = g.write(req(source="rollback"))
        self.assertEqual((out.status, out.error), (STATUS_REFUSED, "E_KILL_SWITCH"))
        self.assertEqual(self.mock.calls, [])


if __name__ == "__main__":
    unittest.main()
