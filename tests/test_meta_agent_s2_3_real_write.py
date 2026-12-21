"""S2-3 (no DB): real-write mode for the L1 pilot against a fake Graph API on 127.0.0.1 (tests.meta_agent_s2_3_support).

Flag and ad account allowlist (fail closed), the conditional _mock_of, GraphWriteTransport / GraphReader (token in the
body or header, never in the URL or a log), the L1 limits, 5 CRs a day, blackout and approval kept, unknown outcomes
never resent, rate-limit codes, tenant isolation, the real quota ledger, the access tier default, the worker and the
final checkpoint without data. In memory, FakeClock. No Meta, no model; the outbound network guard is on.
"""
from __future__ import annotations

import json
import logging
import os
import unittest
import uuid
from datetime import timedelta
from typing import Any
from unittest import mock as umock

import tests.test_meta_agent_gd3_d13_api as d13api
from ptt_meta import gd3_worker
from ptt_meta.agent_flags import CATALOG, GD3_REAL_WRITE, GD3_STUB_RUNTIME, GD3_WORKER, gd3_flag_names
from ptt_meta.campaign_write import (
    campaign_write_allowed,
    pilot_ad_account_allowed,
    pilot_ad_accounts,
    real_write_mode,
)
from ptt_meta.change_requests import ChangeItem
from ptt_meta.cr_api_runtime import RUNTIME_OFF, RUNTIME_REAL, RUNTIME_STUB, runtime_deps, runtime_mode
from ptt_meta.cr_approvals import CrApprovalError, approve_change_request
from ptt_meta.draft_gateway import DraftGateway, DraftGatewayError
from ptt_meta.executor import ExecutorError, LiveObjects, _mock_of, execute_change_request, run_executor_pass
from ptt_meta.graph_reader import GraphReader, GraphReadError
from ptt_meta.graph_write_transport import GraphWriteTransport
from ptt_meta.kill_switches import activate_kill_switch
from ptt_meta.real_write_pilot import (
    E_L1_ACTION,
    E_L1_BUDGET_STEP,
    E_L1_BUDGET_UNREADABLE,
    E_L1_FIELD,
    E_L1_STATUS,
    E_PILOT_DAILY_LIMIT,
    account_day,
    daily_limit_refusal,
    l1_refusal,
)
from ptt_meta.real_write_runtime import (
    RealQuotaLedger,
    RealQuotaSource,
    RealWriteQuotaGate,
    checkpoint_days,
    quota_points,
    real_write_gate,
)
from ptt_meta.write_gateway import (
    E_EDIT_TOO_SOON,
    E_KILL_SWITCH,
    E_QUOTA_EXHAUSTED,
    E_RATE_LIMIT,
    WRITE_POINTS,
    WriteQuotaGate,
    WriteRequest,
    classify_write_error,
)
from tests.meta_agent_gd3_d7_support import ACT, CLIENT, HCM, OTHER, TENANT, fresh
from tests.meta_agent_net_guard import block_outbound_network
from tests.meta_agent_s2_3_support import KEY_ENV, TOKEN_A, TOKEN_B, VERSION, FakeGraph, encrypted

STUB = "PTT_META_CAMPAIGN_WRITE_STUB"
PILOT = "PTT_META_CAMPAIGN_WRITE_PILOT"
ACCOUNTS = "PTT_META_CAMPAIGN_WRITE_PILOT_AD_ACCOUNTS"
K0 = "PTT_META_AGENT_KILL_K0"
PROCESS_ENV = {STUB: "0", PILOT: "1", ACCOUNTS: ACT, "PTT_META_CAMPAIGN_WRITE_PILOT_CLIENTS": "",
               "PTT_META_CAMPAIGN_WRITE_PILOT_CAMPAIGNS": ""}
REAL_ENV = {**PROCESS_ENV, **KEY_ENV, GD3_REAL_WRITE: "1", "PTT_META_GRAPH_VERSION": VERSION}
NIGHT_HOURS = 14  # 13:00 in Ho Chi Minh + 14 h = 03:00, inside the blackout


class Base(d13api.ApiBase):
    def setUp(self) -> None:
        super().setUp()
        guard = block_outbound_network()
        guard.__enter__()
        self.addCleanup(guard.__exit__, None, None, None)
        persist = umock.patch("ptt_meta.write_gateway._persist", side_effect=AssertionError("no meta_api_calls"))
        persist.start()
        self.addCleanup(persist.stop)
        env = umock.patch.dict(os.environ, PROCESS_ENV)
        env.start()
        self.addCleanup(env.stop)
        for name in ("DATABASE_URL", "PTT_DATABASE_URL", "PTT_META_ACCESS_TOKEN", "META_ACCESS_TOKEN"):
            os.environ.pop(name, None)
        self.env.update(REAL_ENV)
        self.graph = FakeGraph().start()
        self.addCleanup(self.graph.stop)
        self.graph.objects["as-1"] = {"daily_budget": 100, "status": "ACTIVE", "name": "Old"}
        self.loaded: list[tuple[str, str, str]] = []
        self.accounts = {(TENANT, CLIENT): self.account_row(TENANT, TOKEN_A)}
        self.logs: list[str] = []
        handler = _ListHandler(self.logs)
        root = logging.getLogger()
        previous = root.level
        root.addHandler(handler)
        root.setLevel(logging.DEBUG)
        self.addCleanup(root.removeHandler, handler)
        self.addCleanup(root.setLevel, previous)

    def account_row(self, tenant: str, token: str, scopes: Any = ("ads_read", "ads_management")) -> dict[str, Any]:
        return {"id": str(uuid.uuid4()), "tenant_id": tenant, "client_id": CLIENT, "external_account_id": ACT,
                "status": "active", "token_scopes": list(scopes), "access_token_encrypted": encrypted(token, self.env),
                "credential_ref": None, "meta": {}, "token_status": "active"}

    def loader(self, tenant: str, client: str, account: str) -> Any:
        self.loaded.append((tenant, client, account))
        row = self.accounts.get((tenant, client))
        return dict(row) if row else None

    def transport(self, **kw: Any) -> GraphWriteTransport:
        kw.setdefault("timeout", 5)
        return GraphWriteTransport(self.repo, environ=kw.pop("environ", self.env), account_loader=self.loader,
                                   base_url=self.graph.url, clock=self.clock, **kw)

    def real_gate(self, **kw: Any) -> RealWriteQuotaGate:
        env = kw.pop("environ", self.env)
        return real_write_gate(env, kill_switch_store=self.ks, breaker_store=self.cb, repo=self.repo,
                               clock=self.clock, persist_calls=False, transport=self.transport(environ=env, **kw))

    def scheduled(self, old: Any = 100, new: Any = 95, oid: str = "as-1", action: str = "decrease_budget",
                  level: str = "adset", **kw: Any) -> str:
        cr = self.create([ChangeItem(level, oid, old, new)], action=action, key=uuid.uuid4().hex[:8], **kw)
        self.walk(cr, "POLICY_CHECK", "PENDING_APPROVAL", "APPROVED", "SCHEDULED")
        return cr

    def execute(self, cr: str, gate: Any, env: Any = None) -> Any:
        return execute_change_request(self.repo, tenant_id=TENANT, cr_id=cr, gate=gate, fresh_facts=fresh(),
                                      environ=env or self.env, now=self.clock())

    def release(self, cr: str) -> None:
        for key in [k for k, v in self.store.locks.items() if v == cr]:
            del self.store.locks[key]

    def item(self, cr: str, oid: str = "as-1") -> dict[str, Any]:
        return self.row(cr)["meta_response"]["execution"]["items"][oid]

    def assert_no_token_anywhere(self) -> None:
        stored = json.dumps({"rows": {str(k): v for k, v in self.store.rows.items()}, "items": self.store.items},
                            default=str)
        events = json.dumps([e.__dict__ for e in self.sink.events], default=str)
        for token in (TOKEN_A, TOKEN_B):
            self.assertNotIn(token, stored)
            self.assertNotIn(token, events)
            self.assertNotIn(token, "\n".join(self.logs))
        for request in self.graph.requests:
            for token in (TOKEN_A, TOKEN_B):
                self.assertNotIn(token, request["raw_path"])


class _ListHandler(logging.Handler):
    def __init__(self, out: list[str]) -> None:
        super().__init__(logging.DEBUG)
        self.out = out

    def emit(self, record: logging.LogRecord) -> None:
        self.out.append(record.getMessage())


class TestFlagAndAllowlist(unittest.TestCase):
    def test_new_flag_off_by_default_outside_the_catalog(self) -> None:
        self.assertNotIn(GD3_REAL_WRITE, [f.name for f in CATALOG])
        self.assertEqual(len(gd3_flag_names()), 16)
        self.assertFalse(real_write_mode({}))
        self.assertTrue(real_write_mode(REAL_ENV))

    def test_each_missing_condition_turns_real_mode_off(self) -> None:
        for key, value in ((GD3_REAL_WRITE, "0"), (PILOT, "0"), (STUB, "1"), (K0, "1"), (ACCOUNTS, ""),
                           (ACCOUNTS, "abc, ,act_"), (GD3_REAL_WRITE, "2")):
            with self.subTest(key=key, value=value):
                self.assertFalse(real_write_mode({**REAL_ENV, key: value}))

    def test_allowlist_is_normalised_and_fails_closed(self) -> None:
        env = {ACCOUNTS: " act_12, 34 ,abc,act_x"}
        self.assertEqual(pilot_ad_accounts(env), frozenset({"act_12", "act_34"}))
        for account in ("act_12", "12", " act_34 ", "34"):
            self.assertEqual(pilot_ad_account_allowed(account, env), (True, None), account)
        for account in ("act_13", "", None, "act_", "act_123"):
            self.assertEqual(pilot_ad_account_allowed(account, env), (False, "ad_account_not_in_pilot"), account)
        self.assertEqual(pilot_ad_account_allowed("act_12", {}), (False, "pilot_ad_accounts_empty"))

    def test_campaign_write_allowed_unchanged_with_the_flag_off(self) -> None:
        with umock.patch.dict(os.environ, {STUB: "0", PILOT: "1", "PTT_META_CAMPAIGN_WRITE_PILOT_CLIENTS": "",
                                           "PTT_META_CAMPAIGN_WRITE_PILOT_CAMPAIGNS": ""}):
            self.assertEqual(campaign_write_allowed(client_id="c", external_campaign_id="x"), (True, None))
            self.assertEqual(campaign_write_allowed(client_id="c", external_campaign_id="x", ad_account_id="act_9",
                                                    environ={}), (True, None))
            on = {GD3_REAL_WRITE: "1"}
            self.assertEqual(campaign_write_allowed(client_id="c", external_campaign_id="x", ad_account_id="act_9",
                                                    environ=on), (False, "pilot_ad_accounts_empty"))
            on[ACCOUNTS] = "act_1"
            self.assertEqual(campaign_write_allowed(client_id="c", external_campaign_id="x", ad_account_id="act_9",
                                                    environ=on), (False, "ad_account_not_in_pilot"))
            self.assertEqual(campaign_write_allowed(client_id="c", external_campaign_id="x", ad_account_id="1",
                                                    environ=on), (True, None))
            os.environ["PTT_META_CAMPAIGN_WRITE_PILOT_CLIENTS"] = "other"
            self.assertEqual(campaign_write_allowed(client_id="c", external_campaign_id="x", ad_account_id="1",
                                                    environ=on), (False, "client_not_in_pilot"))

    def test_runtime_mode_and_both_flags_on_never_give_a_real_transport(self) -> None:
        with umock.patch.dict(os.environ, {STUB: "0"}):
            self.assertEqual(runtime_mode({}), RUNTIME_OFF)
            self.assertEqual(runtime_mode(REAL_ENV), RUNTIME_REAL)
            self.assertEqual(runtime_mode({**REAL_ENV, GD3_STUB_RUNTIME: "1"}), RUNTIME_OFF)
            deps = runtime_deps({**REAL_ENV, GD3_STUB_RUNTIME: "1"}, repo=None, kill_store=None, breaker_store=None)
            self.assertEqual(deps, {"write_gate": None, "reader": None})
        with umock.patch.dict(os.environ, {STUB: "1"}):
            self.assertEqual(runtime_mode({**REAL_ENV, STUB: "1", GD3_STUB_RUNTIME: "1"}), RUNTIME_STUB)
            gate = runtime_deps({**REAL_ENV, STUB: "1", GD3_STUB_RUNTIME: "1"}, repo=None, kill_store=None,
                                breaker_store=None)["write_gate"]
            self.assertIsNone(gate.transport)

    def test_worker_enabled_needs_its_flag_and_a_runtime(self) -> None:
        with umock.patch.dict(os.environ, {STUB: "0"}):
            self.assertFalse(gd3_worker.worker_enabled(REAL_ENV))
            self.assertTrue(gd3_worker.worker_enabled({**REAL_ENV, GD3_WORKER: "1"}))
            self.assertTrue(gd3_worker.worker_enabled({**REAL_ENV, GD3_WORKER: "1", K0: "1"}))
            self.assertFalse(gd3_worker.worker_enabled({**REAL_ENV, GD3_WORKER: "1", ACCOUNTS: ""}))
            self.assertFalse(gd3_worker.worker_enabled({**REAL_ENV, GD3_WORKER: "1", GD3_STUB_RUNTIME: "1"}))

    def test_rate_limit_codes(self) -> None:
        for code in ("17", "32", "4", "80004", 17):
            self.assertEqual(classify_write_error(code), E_RATE_LIMIT, code)
        self.assertEqual(classify_write_error("613"), E_RATE_LIMIT)
        self.assertEqual(classify_write_error("613", "4841018"), E_EDIT_TOO_SOON)
        self.assertEqual(classify_write_error("190"), "E_AUTH")
        self.assertEqual(classify_write_error("100"), "E_META_VALIDATION")


class TestL1Rules(unittest.TestCase):
    def ok(self) -> tuple[bool, Any]:
        return True, 100

    def test_fields_status_and_actions(self) -> None:
        self.assertIsNone(l1_refusal(field="status", value="PAUSED", source="agent", action="pause_adset", current=self.ok))
        self.assertIsNone(l1_refusal(field="name", value="New", source="human", action="rename", current=self.ok))
        self.assertEqual(l1_refusal(field="bid_amount", value=1, source="agent", action="x", current=self.ok), E_L1_FIELD)
        self.assertEqual(l1_refusal(field="status", value="DELETED", source="agent", action="x", current=self.ok),
                         E_L1_STATUS)
        for action in ("create_draft", "audience_create", "audience_refresh"):
            self.assertEqual(l1_refusal(field="status", value="PAUSED", source="agent", action=action,
                                        current=self.ok), E_L1_ACTION)

    def test_budget_step_ten_percent_and_unreadable(self) -> None:
        for new, expected in ((110, None), (90, None), (111, E_L1_BUDGET_STEP), (89, E_L1_BUDGET_STEP)):
            self.assertEqual(l1_refusal(field="daily_budget", value=new, source="agent", action="b",
                                        current=self.ok), expected, new)
        for current in ((False, None), (True, None), (True, 0), (True, -5), (True, "x")):
            self.assertEqual(l1_refusal(field="daily_budget", value=100, source="agent", action="b",
                                        current=lambda c=current: c), E_L1_BUDGET_UNREADABLE, current)

        def boom() -> tuple[bool, Any]:
            raise RuntimeError("down")

        self.assertEqual(l1_refusal(field="lifetime_budget", value=100, source="agent", action="b", current=boom),
                         E_L1_BUDGET_UNREADABLE)

    def test_rollback_is_exempt_from_the_step_only(self) -> None:
        self.assertIsNone(l1_refusal(field="daily_budget", value=50, source="rollback", action="b", current=self.ok))
        self.assertEqual(l1_refusal(field="status", value="ARCHIVED", source="rollback", action="b",
                                    current=self.ok), E_L1_STATUS)

    def test_account_day_and_checkpoint_days(self) -> None:
        from datetime import datetime, timezone
        from zoneinfo import ZoneInfo

        moment = datetime(2026, 12, 19, 18, 0, tzinfo=timezone.utc)  # 01:00 on Dec 20 in Ho Chi Minh
        start, end = account_day(HCM, moment)
        self.assertEqual((start.isoformat(), end.isoformat()),
                         ("2026-12-19T17:00:00+00:00", "2026-12-20T17:00:00+00:00"))
        self.assertIsNone(account_day("", moment))
        self.assertIsNone(account_day("Mars/Base", moment))
        before, after = checkpoint_days(moment, 72, ZoneInfo(HCM))
        self.assertEqual([d.isoformat() for d in after], ["2026-12-21", "2026-12-22"])
        self.assertEqual([d.isoformat() for d in before], ["2026-12-18", "2026-12-19"])
        self.assertEqual(checkpoint_days(moment, 4, ZoneInfo(HCM)), ([], []))


class TestMockOf(Base):
    def test_transport_accepted_only_as_graph_transport_in_real_mode(self) -> None:
        real = self.real_gate()
        self.assertIsInstance(_mock_of(real, self.env), LiveObjects)
        for env in ({**self.env, GD3_REAL_WRITE: "0"}, {**self.env, PILOT: "0"}, {**self.env, STUB: "1"},
                    {**self.env, K0: "1"}, {**self.env, ACCOUNTS: ""}):
            with self.subTest(env={k: env[k] for k in (GD3_REAL_WRITE, PILOT, STUB, ACCOUNTS)}):
                with self.assertRaises(ExecutorError) as caught:
                    _mock_of(real, env)
                self.assertEqual(caught.exception.code, "write_transport_not_allowed")
        other = WriteQuotaGate(transport=lambda req: None, clock=self.clock, environ=self.env)
        with self.assertRaises(ExecutorError):
            _mock_of(other, self.env)
        both = WriteQuotaGate(transport=self.transport(), mock=self.mock, clock=self.clock, environ=self.env)
        with self.assertRaises(ExecutorError):
            _mock_of(both, self.env)
        self.assertIs(_mock_of(self.gate, self.env), self.mock)

    def test_d11_and_d12_never_take_the_real_transport(self) -> None:
        with self.assertRaises(DraftGatewayError):
            DraftGateway(self.real_gate(), environ=self.env)
        self.assertFalse(getattr(self.transport(), "audience_fake", False))
        self.assertEqual(self.graph.requests, [])


class TestRealExecutor(Base):
    def test_budget_within_ten_percent_reads_then_writes(self) -> None:
        cr = self.scheduled()
        result = self.execute(cr, self.real_gate())
        self.assertEqual(result.status, "SUCCESS")
        self.assertEqual(self.graph.objects["as-1"]["daily_budget"], 95)
        posts, gets = self.graph.posts(), self.graph.gets()
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0]["path"], f"/{VERSION}/as-1")
        self.assertEqual(posts[0]["form"], {"daily_budget": "95", "access_token": TOKEN_A})
        self.assertEqual(posts[0]["query"], {})
        self.assertGreaterEqual(len(gets), 2)  # AC-9 and the L1 budget step
        self.assertTrue(all(g["headers"].get("authorization") == f"OAuth {TOKEN_A}" for g in gets))
        self.assertTrue(all(g["query"] == {"fields": "daily_budget"} for g in gets))
        self.assertEqual(self.item(cr)["state"], "applied")
        self.assert_no_token_anywhere()

    def test_budget_over_ten_percent_is_refused_without_a_post(self) -> None:
        cr = self.scheduled(100, 80)
        result = self.execute(cr, self.real_gate())
        self.assertEqual(result.status, "FAILED")
        self.assertEqual(self.item(cr)["error"], E_L1_BUDGET_STEP)
        self.assertEqual(self.graph.posts(), [])
        self.assertEqual(self.graph.objects["as-1"]["daily_budget"], 100)

    def test_ac9_conflict_with_the_live_value(self) -> None:
        self.graph.objects["as-1"]["daily_budget"] = 120
        cr = self.scheduled(100, 95)
        self.assertEqual(self.execute(cr, self.real_gate()).status, "DRAFT")
        self.assertEqual(self.graph.posts(), [])

    def test_pause_and_resume(self) -> None:
        cr = self.scheduled("ACTIVE", "PAUSED", action="pause_adset")
        self.assertEqual(self.execute(cr, self.real_gate()).status, "SUCCESS")
        self.assertEqual(self.graph.objects["as-1"]["status"], "PAUSED")
        self.release(cr)
        self.clock.advance(minutes=1)
        back = self.scheduled("PAUSED", "ACTIVE", action="resume")
        self.assertEqual(self.execute(back, self.real_gate()).status, "SUCCESS")
        self.assertEqual(self.graph.objects["as-1"]["status"], "ACTIVE")
        self.assertEqual([p["form"]["status"] for p in self.graph.posts()], ["PAUSED", "ACTIVE"])

    def test_name_and_url_tags(self) -> None:
        cr = self.scheduled("Old", "New", action="rename")
        self.assertEqual(self.execute(cr, self.real_gate()).status, "SUCCESS")
        self.assertEqual(self.graph.objects["as-1"]["name"], "New")
        self.graph.objects["ad-1"] = {"url_tags": "a=1"}
        tags = self.scheduled("a=1", "a=2", oid="ad-1", action="rename", level="ad", diff={"field": "url_tags"})
        self.assertEqual(self.execute(tags, self.real_gate()).status, "SUCCESS")
        self.assertEqual(self.graph.objects["ad-1"]["url_tags"], "a=2")

    def test_read_back_sees_the_live_value(self) -> None:
        cr = self.scheduled()
        gate = self.real_gate()
        self.execute(cr, gate)
        reader = gate.transport.reader.for_tenant(TENANT)
        self.assertEqual(reader.read("as-1", "daily_budget"), (True, 95))
        self.assertEqual(reader.read("as-1", "status"), (True, "ACTIVE"))
        self.graph.objects.pop("as-1")
        self.assertEqual(reader.read("as-1", "daily_budget"), (False, None))
        with self.assertRaises(GraphReadError):
            reader.read("unknown-object", "daily_budget")
        with self.assertRaises(Exception):
            GraphReader(self.repo, environ=self.env).read("as-1", "daily_budget")

    def test_object_missing_on_meta_fails_without_a_post(self) -> None:
        self.graph.objects.pop("as-1")
        cr = self.scheduled()
        self.assertEqual(self.execute(cr, self.real_gate()).status, "FAILED")
        self.assertEqual(self.item(cr)["error"], "E_NOT_FOUND")
        self.assertEqual(self.graph.posts(), [])

    def test_read_error_waits_without_a_post(self) -> None:
        self.graph.read_script.append((500, {"error": {"code": 2}}))
        cr = self.scheduled()
        result = self.execute(cr, self.real_gate())
        self.assertEqual((result.status, result.outcome), ("EXECUTING", "waiting"))
        self.assertEqual(self.graph.posts(), [])

    def test_ads_read_token_is_not_write_capable(self) -> None:
        self.accounts[(TENANT, CLIENT)] = self.account_row(TENANT, TOKEN_A, scopes=("ads_read",))
        cr = self.scheduled()
        self.assertEqual(self.execute(cr, self.real_gate()).status, "FAILED")
        self.assertEqual(self.item(cr)["error"], "token_not_write_capable")
        self.assertEqual(self.graph.posts(), [])

    def test_token_rotation_flag_is_required(self) -> None:
        from ptt_meta.token_vault import WriteTokenError, resolve_meta_write_token

        cr = self.scheduled()
        env = {**self.env, "PTT_META_AGENT_TOKEN_ROTATION_ENABLED": "0"}
        result = self.execute(cr, self.real_gate(environ=env), env)
        # Without the D9 ring the versioned token does not even decrypt for the AC-9 read: nothing is sent.
        self.assertEqual((result.status, result.reason), ("EXECUTING", "E_GRAPH_READ_FAILED"))
        self.assertEqual(self.graph.requests, [])
        with self.assertRaises(WriteTokenError) as caught:
            resolve_meta_write_token(dict(self.accounts[(TENANT, CLIENT)]), environ=env)
        self.assertEqual(caught.exception.code, "token_rotation_disabled")

    def test_every_missing_condition_sends_nothing(self) -> None:
        cases = [({GD3_REAL_WRITE: "0"}, "raise"), ({PILOT: "0"}, "raise"), ({STUB: "1"}, "raise"),
                 ({K0: "1"}, "raise"), ({ACCOUNTS: ""}, "raise"), ({ACCOUNTS: "act_2"}, "ad_account_not_in_pilot")]
        for extra, expected in cases:
            with self.subTest(extra=extra):
                cr = self.scheduled()
                env = {**self.env, **extra}
                with umock.patch.dict(os.environ, {k: v for k, v in extra.items() if k in PROCESS_ENV}):
                    if expected == "raise":
                        with self.assertRaises(ExecutorError) as caught:
                            self.execute(cr, self.real_gate(environ=env), env)
                        self.assertEqual(caught.exception.code, "write_transport_not_allowed")
                    else:
                        result = self.execute(cr, self.real_gate(environ=env), env)
                        self.assertEqual((result.status, result.reason), ("ON_HOLD", expected))
                self.release(cr)
        self.assertEqual(self.graph.requests, [])

    def test_transport_checks_again_right_before_the_send(self) -> None:
        cr = self.scheduled()
        gate = self.real_gate()
        req = WriteRequest(tenant_id=TENANT, ad_account_id=ACT, object_id="as-1", field="daily_budget", value=95,
                           meta_call_key="k-s23", client_id=CLIENT, cr_id=cr, expected=100)
        transport = gate.transport
        refusals = {
            "real_write_mode_off": {**self.env, ACCOUNTS: ""},
            "ad_account_not_in_pilot": None,
        }
        transport.environ = refusals["real_write_mode_off"]
        self.assertEqual(transport(req).error, "real_write_mode_off")
        transport.environ = self.env
        self.assertEqual(transport(WriteRequest(**{**req.__dict__, "ad_account_id": "act_2"})).error,
                         "ad_account_not_in_pilot")
        self.assertEqual(transport(req).error, "real_write_cr_mismatch")  # the CR is SCHEDULED, not EXECUTING
        self.assertEqual(transport(WriteRequest(**{**req.__dict__, "cr_id": None})).error, "real_write_cr_mismatch")
        self.assertEqual(transport(WriteRequest(**{**req.__dict__, "object_id": "as-1/../x"})).error,
                         "write_value_invalid")
        transport.environ = {**self.env, "PTT_META_GRAPH_VERSION": ""}
        self.assertEqual(transport(req).error, "graph_version_unset")
        self.assertEqual(self.graph.requests, [])

    def test_more_than_five_crs_a_day_holds_the_sixth(self) -> None:
        for n in range(5):
            oid = f"as-{n + 10}"
            self.graph.objects[oid] = {"daily_budget": 100}
            cr = self.scheduled(oid=oid)
            self.assertEqual(self.execute(cr, self.real_gate()).status, "SUCCESS", n)
            self.clock.advance(minutes=1)
        self.graph.objects["as-20"] = {"daily_budget": 100}
        sixth = self.scheduled(oid="as-20")
        result = self.execute(sixth, self.real_gate())
        self.assertEqual((result.status, result.reason), ("ON_HOLD", E_PILOT_DAILY_LIMIT))
        self.assertEqual(len(self.graph.posts()), 5)
        row = dict(self.row(sixth), source="rollback")
        with self.repo.unit(TENANT) as unit:
            self.assertIsNone(daily_limit_refusal(unit, row, self.clock()))
            self.assertEqual(daily_limit_refusal(unit, dict(self.row(sixth)), self.clock()), E_PILOT_DAILY_LIMIT)
            self.assertEqual(daily_limit_refusal(unit, dict(self.row(sixth), account_timezone=""), self.clock()),
                             "pilot_day_unknown")
            self.assertIsNone(daily_limit_refusal(unit, dict(self.row(sixth)), self.clock() + timedelta(days=1)))

    def test_blackout_still_holds_in_real_mode(self) -> None:
        cr = self.scheduled()
        self.clock.advance(hours=NIGHT_HOURS)
        result = self.execute(cr, self.real_gate())
        self.assertEqual(result.status, "ON_HOLD")
        self.assertEqual(self.graph.requests, [])

    def test_approval_is_still_required(self) -> None:
        cr = self.create([ChangeItem("adset", "as-1", 100, 95)], key="appr")
        self.walk(cr, "POLICY_CHECK", "PENDING_APPROVAL")
        run_executor_pass(self.repo, tenant_id=TENANT, gate=self.real_gate(), fresh_facts=fresh(),
                          kill_switch_store=self.ks, breaker_store=self.cb, environ=self.env, now=self.clock())
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")
        self.assertEqual(self.execute(cr, self.real_gate()).status, "PENDING_APPROVAL")
        self.assertEqual(self.graph.requests, [])

    def test_timeout_is_unknown_and_never_resent(self) -> None:
        self.graph.script.append((200, {"success": True}, 1.5))
        cr = self.scheduled()
        result = self.execute(cr, self.real_gate(timeout=0.5))
        self.assertEqual(result.status, "PARTIAL")
        self.assertTrue(result.verify_required)
        self.assertEqual(self.item(cr)["state"], "unknown")
        self.clock.advance(minutes=5)
        self.execute(cr, self.real_gate(timeout=0.5))
        run_executor_pass(self.repo, tenant_id=TENANT, gate=self.real_gate(), fresh_facts=fresh(),
                          kill_switch_store=self.ks, breaker_store=self.cb, environ=self.env, now=self.clock())
        self.assertEqual(len(self.graph.posts()), 1)

    def test_server_error_is_unknown_and_never_resent(self) -> None:
        self.graph.script.append((503, {"error": {"code": 2, "message": "down"}}, 0))
        cr = self.scheduled()
        self.assertEqual(self.execute(cr, self.real_gate()).status, "PARTIAL")
        self.assertEqual(self.item(cr)["error"], "E_META_SERVER")
        self.execute(cr, self.real_gate())
        self.assertEqual(len(self.graph.posts()), 1)

    def test_unclear_success_body_is_unknown(self) -> None:
        self.graph.script.append((200, {"result": "maybe"}, 0))
        cr = self.scheduled()
        self.assertEqual(self.execute(cr, self.real_gate()).status, "PARTIAL")
        self.assertEqual(self.item(cr)["state"], "unknown")

    def test_dispatching_item_found_on_resume_is_not_resent(self) -> None:
        cr = self.scheduled()
        gate = self.real_gate()
        with umock.patch.object(GraphWriteTransport, "__call__", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.execute(cr, gate)
        self.assertEqual(self.item(cr)["state"], "dispatching")
        self.clock.advance(minutes=10)
        result = self.execute(cr, self.real_gate())
        self.assertEqual((result.status, self.item(cr)["state"], self.item(cr)["error"]),
                         ("PARTIAL", "unknown", "E_RESUMED_UNKNOWN"))
        self.assertEqual(self.graph.posts(), [])

    def test_meta_rate_limit_codes_wait(self) -> None:
        for code, sub, expected in ((17, None, E_RATE_LIMIT), (32, None, E_RATE_LIMIT), (80004, None, E_RATE_LIMIT),
                                    (613, None, E_RATE_LIMIT), (613, 4841018, E_EDIT_TOO_SOON)):
            with self.subTest(code=code, sub=sub):
                oid = f"rl-{code}-{sub}"
                self.graph.objects[oid] = {"daily_budget": 100}
                error = {"code": code, **({"error_subcode": sub} if sub else {})}
                self.graph.script.append((400, {"error": error}, 0))
                cr = self.scheduled(oid=oid)
                result = self.execute(cr, self.real_gate())
                self.assertEqual((result.status, result.outcome, result.reason), ("EXECUTING", "waiting", expected))
                self.clock.advance(minutes=1)

    def test_tenant_b_never_uses_tenant_a(self) -> None:
        self.accounts[(OTHER, CLIENT)] = self.account_row(OTHER, TOKEN_B)
        cr = self.scheduled()
        gate = self.real_gate()
        self.assertEqual(self.execute(cr, gate).status, "SUCCESS")
        with self.assertRaises(GraphReadError) as caught:
            gate.transport.reader.for_tenant(OTHER).read("as-1", "daily_budget")
        self.assertEqual(caught.exception.code, "object_account_unknown")
        req = WriteRequest(tenant_id=OTHER, ad_account_id=ACT, object_id="as-1", field="daily_budget", value=96,
                           meta_call_key="k-b", client_id=CLIENT, cr_id=cr, expected=95)
        self.assertEqual(gate.transport(req).error, "real_write_cr_mismatch")
        self.assertTrue(all(t == TENANT for t, _, _ in self.loaded))
        tokens = {p["form"]["access_token"] for p in self.graph.posts()}
        self.assertEqual(tokens, {TOKEN_A})

    def test_k0_and_k3_stop_a_rollback_write_before_the_transport(self) -> None:
        req = WriteRequest(tenant_id=TENANT, ad_account_id=ACT, object_id="as-1", field="daily_budget", value=50,
                           meta_call_key="k-rb", client_id=CLIENT, source="rollback", cr_id=str(uuid.uuid4()))
        k0 = real_write_gate({**self.env, K0: "1"}, kill_switch_store=self.ks, breaker_store=self.cb, repo=self.repo,
                             clock=self.clock, persist_calls=False, transport=self.transport())
        self.assertEqual(k0.write(req).error, E_KILL_SWITCH)
        activate_kill_switch(self.ks, tenant_id=TENANT, level="K3", scope_id=ACT, actor="a1", reason="test",
                             environ=self.env)
        outcome = self.real_gate().write(req)
        self.assertEqual((outcome.status, outcome.error), ("refused", E_KILL_SWITCH))
        outside = WriteRequest(**{**req.__dict__, "ad_account_id": "act_2"})
        self.assertEqual(self.transport()(outside).error, "ad_account_not_in_pilot")
        self.assertEqual(self.graph.requests, [])

    def test_logs_and_store_hold_no_token(self) -> None:
        cr = self.scheduled()
        self.execute(cr, self.real_gate())
        self.graph.script.append((400, {"error": {"code": 190, "message": f"bad {TOKEN_A}"}}, 0))
        self.release(cr)
        self.clock.advance(minutes=1)
        self.graph.objects["as-2"] = {"daily_budget": 100}
        bad = self.scheduled(oid="as-2")
        self.assertEqual(self.execute(bad, self.real_gate()).status, "FAILED")
        self.assert_no_token_anywhere()


class TestRealQuotaAndTier(Base):
    def test_db_counts_failed_and_in_flight_items(self) -> None:
        now = self.clock()
        rows = [{"status": "EXECUTING", "attempts": 1, "started_at": (now - timedelta(minutes=10)).isoformat()},
                {"status": "FAILED", "attempts": 2, "finished_at": (now - timedelta(seconds=30)).isoformat()},
                {"status": "PARTIAL", "attempts": 1, "finished_at": (now - timedelta(seconds=600)).isoformat()},
                {"status": "SUCCESS", "attempts": 0, "finished_at": now.isoformat()}]
        points = quota_points(rows, now, timedelta(seconds=300))
        self.assertEqual(sum(p for _, p in points), WRITE_POINTS * 3)

    def test_executed_writes_count_across_gates(self) -> None:
        cr = self.scheduled()
        self.execute(cr, self.real_gate())
        fresh_gate = self.real_gate()
        self.assertEqual(fresh_gate.precheck_slot(TENANT, ACT, None)[2], WRITE_POINTS)
        self.assertEqual(fresh_gate.precheck_slot(OTHER, ACT, None)[2], 0)
        self.assertEqual(RealQuotaSource(self.repo)((TENANT, "1"), self.clock(), timedelta(seconds=300)),
                         [(self.clock(), WRITE_POINTS)])

    def test_ram_only_usage_is_added_not_maxed(self) -> None:
        ledger = RealQuotaLedger(lambda key, now, window: [(now, 6)])
        key, now = (TENANT, ACT), self.clock()
        ledger.spend(key, WRITE_POINTS, now)
        self.assertEqual(ledger.used(key, now), 6)
        ledger.spend(key, 1, now)  # a read lives only here
        self.assertEqual(ledger.used(key, now), 7)
        snapshot = umock.Mock(util_pct=50.0, regain_seconds=None)
        ledger.calibrate(key, snapshot, 60, now)
        self.assertEqual(ledger.used(key, now), 30)

    def test_unreadable_store_is_exhausted(self) -> None:
        gate = self.real_gate()
        with umock.patch.object(RealQuotaSource, "__call__", side_effect=RuntimeError("db down")):
            self.assertEqual(gate.precheck_slot(TENANT, ACT, None)[0], E_QUOTA_EXHAUSTED)

    def test_access_tier_defaults_to_limited(self) -> None:
        gate = self.real_gate()
        self.assertEqual(gate.tier_for(TENANT, ACT), "limited")
        self.assertEqual(gate.precheck_slot(TENANT, ACT, None)[3], 60)
        gate._tier_reader = lambda t, a: "full"
        self.assertEqual(gate.precheck_slot(TENANT, ACT, None)[3], 9000)
        for value in ("", "standard", None, "FULL "):
            gate._tier_reader = lambda t, a, v=value: v
            self.assertEqual(gate.tier_for(TENANT, ACT), "limited", value)

        def boom(t: str, a: str) -> str:
            raise RuntimeError("no grant")

        gate._tier_reader = boom
        self.assertEqual(gate.tier_for(TENANT, ACT), "limited")


class TestWorkerRealMode(Base):
    def setUp(self) -> None:
        super().setUp()
        self.env[GD3_WORKER] = "1"
        self.store.accounts[(TENANT, CLIENT, ACT)] = {"channel": "meta", "status": "active", "currency": "VND",
                                                      "timezone_name": HCM}

    def draft(self) -> str:
        return self.create([ChangeItem("adset", "as-1", 100, 95)], source="human", submitted_by="m1", tz=None,
                           recommendation_id=str(uuid.uuid4()), key=uuid.uuid4().hex[:8], currency=None)

    def run_worker(self, **kw: Any) -> gd3_worker.WorkerRun:
        from contextlib import contextmanager

        @contextmanager
        def free() -> Any:
            yield True

        return gd3_worker.run_once(self.repo, environ=kw.pop("environ", self.env), tenants=lambda: [TENANT],
                                   lock=free, kill_store=self.ks, breaker_store=self.cb, clock=self.clock,
                                   gate_factory=lambda: self.real_gate(), **kw)

    def approve(self, cr: str) -> str:
        stores = {"kill_switch_store": self.ks, "breaker_store": self.cb, "write_gate": self.gate}
        for signer in ("p1", "a1", "a2"):
            if self.row(cr)["status"] != "PENDING_APPROVAL":
                break
            try:
                approve_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id=signer, action={},
                                       context=fresh(), environ=self.env, now=self.clock(), stores=stores)
            except CrApprovalError:
                continue
        return self.row(cr)["status"]

    def test_final_checkpoint_without_data_stays_monitoring(self) -> None:
        cr = self.draft()
        self.run_worker()
        self.assertEqual(self.approve(cr), "SCHEDULED")
        self.run_worker()
        self.assertEqual(self.row(cr)["status"], "MONITORING")
        self.assertEqual(len(self.graph.posts()), 1)
        for _ in range(12):
            self.clock.advance(hours=24)
            self.run_worker()
        row = self.row(cr)
        self.assertEqual(row["status"], "MONITORING")
        self.assertEqual(row["verification_status"], "pending")
        note = row["meta_response"]["verification"]["verified_note"]
        self.assertEqual((note["status_kept"], note["why"]), ("MONITORING", "real_write_insufficient_data_or_drift"))
        self.assertEqual(len(self.graph.posts()), 1)
        self.assert_no_token_anywhere()

    def test_rollback_goes_through_the_real_path(self) -> None:
        cr = self.draft()
        self.run_worker()
        self.approve(cr)
        self.run_worker()
        self.assertEqual((self.row(cr)["status"], self.graph.objects["as-1"]["daily_budget"]), ("MONITORING", 95))
        self.clock.advance(minutes=1)
        reader = self.real_gate().transport.reader.for_tenant(TENANT)
        stores = {"kill_switch_store": self.ks, "breaker_store": self.cb, "write_gate": self.gate}
        rb = self.request(cr, actor="m1", reader=reader, stores=stores).rollback_cr_id
        self.assertEqual(self.approve(rb), "SCHEDULED")
        self.run_worker()
        self.assertEqual(self.row(cr)["status"], "ROLLED_BACK")
        self.assertEqual(self.graph.objects["as-1"]["daily_budget"], 100)
        self.assertEqual([p["form"]["daily_budget"] for p in self.graph.posts()], ["95", "100"])

    def test_k0_stops_the_real_worker(self) -> None:
        cr = self.draft()
        self.run_worker()
        self.approve(cr)
        run = self.run_worker(environ={**self.env, K0: "1"})
        self.assertEqual(run.outcome, "k0")
        self.assertEqual(self.graph.requests, [])
        self.assertEqual(self.row(cr)["status"], "SCHEDULED")


if __name__ == "__main__":
    unittest.main()
