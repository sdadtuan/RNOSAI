"""GĐ3 D12 (no DB): A1 draft roles, A2 multi-encoded status scan, then experiments / audiences / creative bandit.
No network, no model, no Meta, no real PII (every customer value below is fake and marked FAKE)."""
from __future__ import annotations

import hashlib
import json
import os
import random
import shutil
import tempfile
import unittest
import uuid
from datetime import timedelta
from fractions import Fraction
from pathlib import Path
from typing import Any
from unittest import mock as umock

from ptt_meta import audiences as au
from ptt_meta import creative_bandit as cb
from ptt_meta import experiments as ex
from ptt_meta.agent_flags import CATALOG, flag_enabled, kill_k0_engaged
from ptt_meta.change_requests import ChangeItem, ChangeRequestError, change_type_for
from ptt_meta.cr_api import ADMIN, DECIDE, ROUTES, VIEW, Deps, Identity, dispatch
from ptt_meta.cr_approvals import CrApprovalError as ApprovalError
from ptt_meta.cr_approvals import approve_change_request
from ptt_meta.cr_server_inputs import run_policy_check_server
from ptt_meta.draft_gateway import MAX_DEPTH, find_non_paused
from ptt_meta.executor import execute_change_request
from ptt_meta.gd3_ledger import EXPERIMENT_KEY, KEYS, LedgerError, append, records
from ptt_meta.meta_audience_mock import MetaAudienceMock
from ptt_meta.meta_policy import simulate_policy
from ptt_meta.policy_params import PolicyDocument, resolve_policy_params
from ptt_meta.write_gateway import WriteQuotaGate
from tests.meta_agent_gd3_d7_support import ACT, CLIENT, DAY, OTHER, TENANT, fresh
from tests.meta_agent_gd3_d11_support import CREATIVE, DraftBase, spec, trusted


def _encode(value: Any, times: int) -> Any:
    for _ in range(times):
        value = json.dumps(value)
    return value


# --- Part A1: the account manager cannot ask for a draft ------------------------------------------------------------


class DraftApiBase(DraftBase):
    def setUp(self) -> None:
        super().setUp()
        self.deps = Deps(repo=self.repo, environ=self.env, write_gate=self.gate, facts=lambda row: fresh(),
                         clock=self.clock, draft_data=self.data)

    def api(self, method: str, path: str, body: Any = None, *, actor: str = "m1", scope: Any = "*",
            tenant: str = TENANT, rid: str = "req-d12-api") -> tuple[int, dict[str, Any]]:
        who = Identity(tenant=tenant, actor=actor, kind="staff", request_id=rid, client_scope=scope)
        raw = b"" if body is None else json.dumps(body).encode()
        return dispatch(self.deps, who, method, path, {}, raw)


class TestA1DraftRoles(DraftApiBase):
    def test_route_table(self) -> None:
        roles = {route.name: route.roles for route in ROUTES}
        self.assertEqual(roles["draft.create"], DECIDE)
        self.assertEqual(roles["draft.preflight"], DECIDE)
        self.assertNotIn("account_manager", roles["draft.create"] | roles["draft.preflight"])
        self.assertIn("account_manager", roles["creative.upload"])
        self.assertIn("account_manager", roles["draft.detail"])

    def test_account_manager_is_refused_before_any_write(self) -> None:
        self.sink.events.clear()
        for path in ("/draft-campaigns", "/draft-campaigns/preflight"):
            with self.subTest(path=path):
                self.assertEqual(self.api("POST", path, spec(), actor="x1"), (403, {"error": "role_forbidden"}))
        self.assertEqual((self.store.rows, self.store.items, self.data.checks, self.fake.calls), ({}, [], [], []))
        self.assertFalse([e for e in self.sink.events if e.action.startswith(("gd3_api.draft", "draft."))])

    def test_account_manager_keeps_view_and_upload_check(self) -> None:
        status, body = self.api("POST", "/draft-campaigns", spec())
        self.assertEqual(status, 200, body)
        self.assertEqual(self.api("GET", f"/draft-campaigns/{body['cr_id']}", actor="x1")[0], 200)
        status, out = self.api("POST", "/creatives/upload", {"client_id": CLIENT, "creative_submission_id": CREATIVE},
                               actor="x1")
        self.assertEqual((status, out["status"]), (200, "checked"), out)

    def test_decide_roles_still_create(self) -> None:
        for actor in ("m1", "p1", "a1"):
            with self.subTest(actor=actor):
                status, body = self.api("POST", "/draft-campaigns", spec(idempotency_key=f"a1-{actor}"), actor=actor)
                self.assertEqual((status, body.get("status")), (200, "PENDING_APPROVAL"), body)


# --- Part A2: JSON text decoding to JSON text is scanned again -------------------------------------------------------


class TestA2MultiEncoded(unittest.TestCase):
    def test_active_at_every_depth_and_encoding(self) -> None:
        shapes = {
            "top": lambda v: {"x": v},
            "targeting": lambda v: {"adset": {"targeting": {"nested": v}}},
            "ads": lambda v: {"adsets": [{"status": "PAUSED", "ads": [{"status": "PAUSED", "creative": v}]}]},
        }
        for times in (2, 3):
            for name, wrap in shapes.items():
                for payload in ({"status": "ACTIVE"}, {"Effective_Status": "ACTIVE"}, {"a": {"configured_status": "X"}}):
                    with self.subTest(times=times, shape=name, payload=payload):
                        found = find_non_paused(wrap(_encode(payload, times)))
                        self.assertEqual(len(found), 1, found)
                        self.assertEqual(found[0].count("<json>"), times)

    def test_paused_encoded_is_not_refused(self) -> None:
        for times in (1, 2, 3):
            with self.subTest(times=times):
                self.assertEqual(find_non_paused({"x": _encode({"status": "PAUSED"}, times)}), [])
                self.assertEqual(find_non_paused({"x": _encode("plain text", times)}), [])

    def test_depth_limit_and_unreadable(self) -> None:
        deep = find_non_paused({"x": _encode({"status": "PAUSED"}, MAX_DEPTH + 2)})
        self.assertEqual(len(deep), 1)
        self.assertTrue(deep[0].endswith("<too_deep>"), deep)
        self.assertEqual(MAX_DEPTH, 12)
        broken = json.dumps('{"status": "ACTIVE"')
        self.assertEqual(find_non_paused({"x": broken}), ["$.x<json><unreadable_json>"])
        self.assertEqual(find_non_paused({"x": '"{\\"status\\": \\"ACT'}), ["$.x<unreadable_json>"])


class TestA2Api(DraftApiBase):
    def test_double_encoded_active_is_refused_with_audit(self) -> None:
        bodies = {
            "top": spec(status=_encode({"status": "ACTIVE"}, 1)),
            "headline": spec(headline=_encode({"status": "ACTIVE"}, 2)),
            "keywords": spec(keywords=[_encode({"adsets": [{"ads": [{"status": "ACTIVE"}]}]}, 3)]),
        }
        for name, body in bodies.items():
            with self.subTest(name=name):
                self.sink.events.clear()
                rid = f"req-d12-a2-{name}"
                status, out = self.api("POST", "/draft-campaigns", body, rid=rid)
                self.assertEqual((status, out["error"]), (400, "draft_status_not_paused"), out)
                event = [e for e in self.sink.events if e.action == "gd3_api.draft.refused"][0]
                self.assertEqual((event.request_id, event.tenant_id), (rid, TENANT))
        self.assertEqual((self.store.rows, self.fake.calls), ({}, []))


# --- Part B: experiments / audiences / creative bandit --------------------------------------------------------------

EXPERIMENTS = "PTT_META_AGENT_EXPERIMENTS_ENABLED"
AUDIENCES = "PTT_META_AGENT_AUDIENCES_ENABLED"
BANDIT = "PTT_META_AGENT_BANDIT_ENABLED"
D12_FLAGS = (EXPERIMENTS, AUDIENCES, BANDIT)
SNAPSHOT = Path(__file__).parent / "fixtures" / "gd3_d4_policy_snapshot_d3.json"
PARAMS = {"incrementality.alpha": 0.05, "incrementality.power": 0.8, "incrementality.mde_relative": 0.2,
          "incrementality.min_test_days": 14, "incrementality.max_test_days": 28}
# FAKE customer data (marked): never real people; the canary strings must never be stored, logged or answered.
CANARY_EMAIL = "FAKE.canary.d12@example.invalid"
CANARY_PHONE = "0900000012"
CANARY_NAME = "FAKECANARY"
FAKE_LIST = [{"email": CANARY_EMAIL, "phone": CANARY_PHONE, "first_name": CANARY_NAME, "last_name": "Test"},
             {"email": "FAKE.two.d12@example.invalid"}, {"phone": "+84 900 000 013"}]
LABELS = {"hook": "h1", "cta": "c1", "format": "image", "offer_presentation": "o1"}


def exp_spec(**kw: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "client_id": CLIENT, "ad_account_id": ACT, "campaign_id": "cmp-1", "hypothesis": "Hook mới tăng CTR",
        "variable": "creative", "primary_metric": "ctr", "baseline_rate": 0.05, "expected_daily_traffic_per_arm": 1000,
        "arms": [{"name": "A", "adset_id": "as-1"}, {"name": "B", "adset_id": "as-2"}]}
    base.update(kw)
    return base


class TestB0Flags(DraftBase):
    def test_catalog_defaults_off(self) -> None:
        for name in D12_FLAGS:
            with self.subTest(flag=name):
                self.assertIn(name, {flag.name for flag in CATALOG})
                self.assertFalse(flag_enabled(name, {}))
                self.assertFalse(flag_enabled(name, self.env))

    def test_flag_off_writes_nothing(self) -> None:
        with self.repo.unit(TENANT) as unit:
            with self.assertRaises(ex.ExperimentError) as caught:
                ex.design_experiment(unit, spec=exp_spec(), actor="m1", params=PARAMS, now=DAY, environ=self.env)
            self.assertEqual(caught.exception.code, "experiments_disabled")
            with self.assertRaises(au.AudienceError) as caught2:
                au.record_consent(unit, client_id=CLIENT, ad_account_id=ACT, reference="HD-1", actor="a1", now=DAY,
                                  environ=self.env)
            self.assertEqual(caught2.exception.code, "audiences_disabled")
            self.assertIsNone(ex.lock_facts(unit, {"external_object_id": "as-1"}, [], self.env))
        with self.assertRaises(au.AudienceError):
            au.create_audience_request(self.repo, self.data, tenant_id=TENANT, actor="m1", spec={}, environ=self.env)
        with self.assertRaises(cb.BanditError) as caught3:
            cb.run_bandit(self.repo, self.data, tenant_id=TENANT, actor="m1", spec={"seed": 1}, inputs=None,
                          environ=self.env)
        self.assertEqual(caught3.exception.code, "bandit_disabled")
        self.assertEqual((self.store.policies, self.store.rows, self.sink.events), ([], {}, []))
        self.assertEqual(ex.policy_checks({}, {}, self.env, lambda *a, **k: {}), [])

    def test_change_types_only_with_the_flag(self) -> None:
        cases = {"ab_test": EXPERIMENTS, "create_audience_rule": AUDIENCES, "create_lookalike": AUDIENCES,
                 "customer_list_upload": AUDIENCES, "bandit_add_creative": BANDIT}
        for action, flag in cases.items():
            with self.subTest(action=action):
                with self.assertRaises(ChangeRequestError):
                    change_type_for(action, {})
                self.assertEqual(change_type_for(action, {flag: "1"}),
                                 "update_ad_creative" if action == "bandit_add_creative" else "create_adset")
        self.assertEqual(change_type_for("pause_ad", {}), "status")

    def test_d3_snapshot_byte_for_byte_with_d12_flags_on(self) -> None:
        cases = json.loads(SNAPSHOT.read_text(encoding="utf-8"))
        with umock.patch.dict(os.environ, {name: "1" for name in D12_FLAGS}):
            for case in cases:
                got = simulate_policy(dict(case["action"]), dict(case["context"]))
                self.assertEqual(json.dumps(got, ensure_ascii=False, sort_keys=True),
                                 json.dumps(case["result"], ensure_ascii=False, sort_keys=True))

    def test_live_checks_identical_with_d12_off_or_idle(self) -> None:
        outputs = []
        for index, extra in enumerate(({}, {AUDIENCES: "1", BANDIT: "1"}, {name: "1" for name in D12_FLAGS})):
            env = {**self.env, **extra}
            cr = self.create([ChangeItem("adset", f"as-9{index}", 100, 95)], key=f"idle-{index}", source="human",
                             submitted_by="m1")
            run_policy_check_server(self.repo, tenant_id=TENANT, cr_id=cr, fresh_facts=fresh(),
                                    stores={"write_gate": self.gate}, environ=env, now=DAY)
            evaluation = [e for e in self.store.evaluations if e["cr_id"] == cr][-1]
            outputs.append((self.row(cr)["status"], evaluation["checks"]))
        self.assertEqual(outputs[0], outputs[1])
        self.assertEqual(outputs[0], outputs[2])


class TestB1Ledger(DraftBase):
    def test_append_only_and_isolated_from_d10_and_d5(self) -> None:
        from ptt_meta.autonomy_promotion import append_record, ledger_records

        with self.repo.unit(TENANT) as unit:
            before = list(unit.active_policies())
            for key in KEYS:
                append(unit, key, object_id="o1", kind="k", actor_id="a1", at=DAY, client_id=CLIENT, scope="account",
                       scope_id=ACT, data={"n": 1})
                append(unit, key, object_id="o1", kind="k", actor_id="a1", at=DAY, client_id=CLIENT, scope="account",
                       scope_id=ACT, data={"n": 2})
            self.assertEqual([r["seq"] for r in records(unit, EXPERIMENT_KEY)], [1, 2])
            self.assertEqual(list(unit.active_policies()), before)
            self.assertEqual(ledger_records(unit, CLIENT, ACT), [])
            append_record(unit, client_id=CLIENT, ad_account_id=ACT, kind="fact", actor_id="a1", at=DAY)
            for key in KEYS:
                self.assertEqual(len(records(unit, key)), 2)
            self.assertEqual(len(ledger_records(unit, CLIENT, ACT)), 1)
            with self.assertRaises(LedgerError):
                records(unit, "meta_autonomy")
            with self.assertRaises(LedgerError):
                append(unit, EXPERIMENT_KEY, object_id="o", kind="k", actor_id="a", at=DAY, client_id=None,
                       scope="tenant", scope_id="x")
        self.assertTrue(all(not doc.active for _, doc in self.store.policies))
        with self.repo.unit(OTHER) as unit:
            self.assertEqual([records(unit, key) for key in KEYS], [[], [], []])
        resolved = resolve_policy_params(tenant_id=TENANT, documents=before)
        with self.repo.unit(TENANT) as unit:
            again = resolve_policy_params(tenant_id=TENANT, documents=list(unit.active_policies()))
        self.assertEqual(resolved.get("PB-03.min_impressions"), again.get("PB-03.min_impressions"))


class TestB2Statistics(unittest.TestCase):
    def test_sample_size_matches_the_formula(self) -> None:
        self.assertEqual(ex.sample_size_per_arm(0.05, 0.2, 0.05, 0.8), 8155)
        self.assertGreater(ex.sample_size_per_arm(0.05, 0.1, 0.05, 0.8), ex.sample_size_per_arm(0.05, 0.2, 0.05, 0.8))
        for bad in ((0.0, 0.2, 0.05, 0.8), (0.05, 0, 0.05, 0.8), (0.05, 0.2, 1.0, 0.8), (0.9, 0.2, 0.05, 0.8),
                    (0.05, True, 0.05, 0.8)):
            with self.subTest(args=bad):
                with self.assertRaises(ex.ExperimentError):
                    ex.sample_size_per_arm(*bad)

    def test_two_proportion_z_test(self) -> None:
        out = ex.two_proportion_test(100, 1000, 130, 1000, 0.05)
        self.assertAlmostEqual(out["z"], 2.1027, places=3)
        self.assertAlmostEqual(out["p_value"], 0.0355, places=3)
        self.assertTrue(out["significant"])
        self.assertLess(out["ci"][0], 0.03)
        self.assertGreater(out["ci"][1], 0.03)
        same = ex.two_proportion_test(0, 10, 0, 10, 0.05)
        self.assertEqual((same["z"], same["p_value"], same["significant"]), (0.0, 1.0, False))
        for bad in ((5, 0, 1, 10), (11, 10, 1, 10), (-1, 10, 1, 10), (1.5, 10, 1, 10), (True, 10, 1, 10)):
            with self.subTest(args=bad):
                with self.assertRaises(ex.ExperimentError) as caught:
                    ex.two_proportion_test(*bad, 0.05)
                self.assertEqual(caught.exception.code, "experiment_data_invalid")


class ExperimentBase(DraftBase):
    def setUp(self) -> None:
        super().setUp()
        self.env[EXPERIMENTS] = "1"

    def design(self, params: Any = None, **kw: Any) -> dict[str, Any]:
        with self.repo.unit(TENANT) as unit:
            return ex.design_experiment(unit, spec=exp_spec(**kw), actor="m1", params=PARAMS if params is None else params,
                                        now=self.clock(), environ=self.env)

    def start(self, exp_id: str) -> dict[str, Any]:
        with self.repo.unit(TENANT) as unit:
            return ex.start_experiment(unit, exp_id, actor="p1", now=self.clock(), environ=self.env)

    def stop(self, exp_id: str, metrics: Any = None) -> dict[str, Any]:
        with self.repo.unit(TENANT) as unit:
            return ex.stop_experiment(unit, exp_id, actor="p1", reason="kết thúc", now=self.clock(), metrics=metrics,
                                      environ=self.env)

    def running(self) -> str:
        exp = self.design()
        self.start(exp["id"])
        return exp["id"]

    def policy(self, cr: str, facts: Any = None) -> str:
        run_policy_check_server(self.repo, tenant_id=TENANT, cr_id=cr, fresh_facts=facts or fresh(),
                                stores={"write_gate": self.gate}, environ=self.env, now=self.clock())
        return self.row(cr)["status"]

    def budget(self, key: str, oid: str = "as-1", **kw: Any) -> str:
        return self.create([ChangeItem("adset", oid, 100, 95)], key=key, source="human", submitted_by="m1", **kw)

    def last_checks(self, cr: str) -> list[dict[str, Any]]:
        return json.loads([e for e in self.store.evaluations if e["cr_id"] == cr][-1]["checks"])


class TestB2Experiments(ExperimentBase):
    def test_design_needs_params_and_traffic(self) -> None:
        unset = self.design(params={})
        self.assertEqual(unset["params_unset"], list(ex.PARAM_KEYS))
        self.assertIsNone(unset["min_sample_per_arm"])
        with self.assertRaises(ex.ExperimentError) as caught:
            self.start(unset["id"])
        self.assertEqual(caught.exception.code, "experiment_params_unset")
        small = self.design(expected_daily_traffic_per_arm=100)
        self.assertEqual((small["min_sample_per_arm"], small["feasible"]), (8155, False))
        with self.assertRaises(ex.ExperimentError) as caught:
            self.start(small["id"])
        self.assertEqual(caught.exception.code, "experiment_underpowered")
        ok = self.design()
        self.assertEqual((ok["feasible"], ok["duration_days"], ok["arms"][0]["budget_share"]), (True, 14, "1/2"))

    def test_invalid_designs_are_refused(self) -> None:
        bad = [{"arms": [{"name": "A", "adset_id": "as-1"}]}, {"variable": "everything"}, {"primary_metric": "roas"},
               {"arms": [{"name": "A", "adset_id": "as-1"}, {"name": "A", "adset_id": "as-1"}]},
               {"duration_days": 7}, {"duration_days": 40}, {"baseline_rate": 1.5}, {"status": "ACTIVE"}]
        for extra in bad:
            with self.subTest(extra=extra):
                with self.assertRaises(ex.ExperimentError) as caught:
                    self.design(**extra)
                self.assertEqual(caught.exception.code, "experiment_invalid")

    def test_start_needs_policy_live_and_free_objects(self) -> None:
        exp = self.design()
        live = self.env.pop("PTT_META_AGENT_POLICY_LIVE_ENABLED")
        with self.assertRaises(ex.ExperimentError) as caught:
            self.start(exp["id"])
        self.assertEqual(caught.exception.code, "policy_live_required")
        self.env["PTT_META_AGENT_POLICY_LIVE_ENABLED"] = live
        self.assertEqual(self.start(exp["id"])["status"], "RUNNING")
        other = self.design(arms=[{"name": "A", "adset_id": "as-1"}, {"name": "B", "adset_id": "as-3"}])
        with self.assertRaises(ex.ExperimentError) as caught:
            self.start(other["id"])
        self.assertEqual(caught.exception.code, "experiment_objects_conflict")
        with self.assertRaises(ex.ExperimentError) as caught:
            self.start(exp["id"])
        self.assertEqual(caught.exception.code, "experiment_status_conflict")

    def test_no_peeking_and_result_is_a_proposal(self) -> None:
        exp_id = self.running()
        metrics = {"as-1": {"impressions": 9000, "clicks": 450}, "as-2": {"impressions": 9000, "clicks": 560}}
        with self.repo.unit(TENANT) as unit:
            early = ex.evaluate(ex.get_experiment(unit, exp_id), metrics, now=self.clock() + timedelta(days=3))
        self.assertEqual((early["concluded"], early["reasons"]), (False, ["min_duration_not_reached"]))
        with self.repo.unit(TENANT) as unit:
            thin = ex.evaluate(ex.get_experiment(unit, exp_id),
                               {"as-1": {"impressions": 100, "clicks": 5}, "as-2": {"impressions": 9000, "clicks": 560}},
                               now=self.clock() + timedelta(days=15))
        self.assertEqual(thin["reasons"], ["min_sample_not_reached"])
        with self.repo.unit(TENANT) as unit:
            with self.assertRaises(ex.ExperimentError):
                ex.evaluate(ex.get_experiment(unit, exp_id), {"as-1": {"impressions": 10, "clicks": 50},
                                                               "as-2": {"impressions": 9000, "clicks": 5}},
                            now=self.clock() + timedelta(days=15))
        self.clock.advance(days=15)
        done = self.stop(exp_id, metrics)
        self.assertEqual(done["status"], "ENDED")
        self.assertTrue(done["result"]["concluded"])
        self.assertEqual(done["result"]["proposal"]["winner"], "B")
        self.assertEqual((self.store.rows, self.gate.calls if hasattr(self.gate, "calls") else []), ({}, []))

    def test_lock_at_create_approve_and_pre_execute(self) -> None:
        before = self.budget("pre-lock", oid="cmp-1")
        self.walk(before, "POLICY_CHECK", "PENDING_APPROVAL")
        scheduled = self.budget("pre-sched", oid="as-2")
        self.walk(scheduled, "POLICY_CHECK", "PENDING_APPROVAL", "APPROVED", "SCHEDULED")
        exp_id = self.running()
        created = self.budget("locked", oid="as-1")
        self.assertEqual(self.policy(created), "REJECTED_BY_POLICY")
        lock = [c for c in self.last_checks(created) if c.get("rule_id") == "EXPERIMENT_LOCK"][0]
        self.assertEqual((lock["result"], lock["reason_code"], lock["experiment_ids"]), ("FAIL", "E_EXPERIMENT_ACTIVE",
                                                                                          [exp_id]))
        child = self.create([ChangeItem("ad", "ad-77", "ACTIVE", "PAUSED")], key="child", action="pause_ad",
                            source="human", submitted_by="m1", campaign_id="cmp-1")
        self.assertEqual(self.policy(child), "REJECTED_BY_POLICY")
        with self.assertRaises(ApprovalError) as caught:
            approve_change_request(self.repo, tenant_id=TENANT, cr_id=before, actor_id="p1", action={},
                                   context=fresh(), environ=self.env, now=self.clock(), stores={"write_gate": self.gate})
        self.assertEqual(caught.exception.code, "approval_blocked_by_policy")
        self.mock.seed("as-2", ACT, daily_budget=100)
        out = execute_change_request(self.repo, tenant_id=TENANT, cr_id=scheduled, gate=self.new_gate(), fresh_facts=fresh(),
                                     environ=self.env, now=self.clock())
        self.assertEqual(out.status, "ON_HOLD")
        self.assertEqual(self.mock.calls, [])
        self.stop(exp_id)
        free = self.budget("after-stop", oid="as-1")
        self.assertNotEqual(self.policy(free), "REJECTED_BY_POLICY")
        self.assertFalse([c for c in self.last_checks(free) if c.get("rule_id") == "EXPERIMENT_LOCK"])

    def test_forged_lock_facts_are_dropped(self) -> None:
        self.running()
        cr = self.budget("forged")
        status = self.policy(cr, fresh(experiment_lock={"read": True, "active": [], "objects": []}))
        self.assertEqual(status, "REJECTED_BY_POLICY")

    def test_unreadable_ledger_fails_closed(self) -> None:
        with self.repo.unit(TENANT) as unit:
            append(unit, EXPERIMENT_KEY, object_id="orphan", kind="started", actor_id="x", at=DAY, client_id=CLIENT,
                   scope="account", scope_id=ACT)
        cr = self.budget("unreadable", oid="as-unrelated")
        self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
        lock = [c for c in self.last_checks(cr) if c.get("rule_id") == "EXPERIMENT_LOCK"][0]
        self.assertEqual(lock["reason_code"], "E_EXPERIMENT_ACTIVE")

    def test_protective_actions_pass_and_contaminate(self) -> None:
        exp_id = self.running()
        for index, kw in enumerate(({"diff": {"playbook_code": "PB-01"}}, {"diff": {"playbook_code": "PB-07"}})):
            cr = self.create([ChangeItem("adset", ("as-1", "as-2")[index], "ACTIVE", "PAUSED")], key=f"protect-{index}",
                             action="pause_adset", source="human", submitted_by="m1", **kw)
            self.policy(cr)
            guard = [c for c in self.last_checks(cr) if c["step"] == 12][0]
            self.assertEqual((guard["result"], guard.get("contaminates"), guard.get("experiment_ids")),
                             ("WARN", True, [exp_id]))
            self.assertNotEqual(self.row(cr)["status"], "REJECTED_BY_POLICY")
        with self.repo.unit(TENANT) as unit:
            row = {"id": "cr-x"}
            marked = ex.note_contamination(unit, row, {ex.CTX_KEY: {"read": True, "active": [exp_id]}},
                                           {"playbook_code": "PB-01"}, now=DAY, environ=self.env)
            again = ex.note_contamination(unit, row, {ex.CTX_KEY: {"read": True, "active": [exp_id]}},
                                          {"playbook_code": "PB-01"}, now=DAY, environ=self.env)
            rollback = ex.note_contamination(unit, {"id": "cr-r"}, {ex.CTX_KEY: {"read": True, "active": [exp_id]},
                                                                     "source": "rollback"}, {}, now=DAY,
                                             environ=self.env)
            state = ex.get_experiment(unit, exp_id)
        self.assertEqual((marked, again, rollback), ([exp_id], [], [exp_id]))
        self.assertTrue(state["contaminated"])
        self.assertEqual(len(state["contaminations"]), 2)


class AudienceBase(DraftBase):
    def setUp(self) -> None:
        super().setUp()
        self.env[AUDIENCES] = "1"
        self.afake = MetaAudienceMock(kill_k0=lambda: kill_k0_engaged(self.env))
        self.agate = WriteQuotaGate(transport=self.afake, clock=self.clock, environ=self.env,
                                    default_access_tier="limited")
        self.source = au.MemoryListSource({"list-1": FAKE_LIST, "list-2": FAKE_LIST[:2]})
        self.store.role_assignments.append((TENANT, "m2", "media_buyer"))

    def consent(self) -> str:
        with self.repo.unit(TENANT) as unit:
            return au.record_consent(unit, client_id=CLIENT, ad_account_id=ACT, reference="HĐ-FAKE-01", actor="a1",
                                     now=self.clock(), environ=self.env)["consent_id"]

    def request(self, spec_: dict[str, Any], **kw: Any) -> dict[str, Any]:
        return au.create_audience_request(self.repo, self.data, tenant_id=TENANT, actor=kw.pop("actor", "m1"),
                                          spec=spec_, source=kw.pop("source", self.source), facts=lambda r, i: fresh(),
                                          stores={"write_gate": self.agate}, environ=self.env, now=self.clock(), **kw)

    def crm(self, key: str = "crm-1", **kw: Any) -> dict[str, Any]:
        return self.request({"idempotency_key": key, "client_id": CLIENT, "ad_account_id": ACT, "type": "crm_list",
                             "name": "Khách cũ (FAKE)", "source_ref": "list-1", "consent_id": self.consent(), **kw})

    def rule(self, key: str = "rule-1") -> dict[str, Any]:
        return self.request({"idempotency_key": key, "client_id": CLIENT, "ad_account_id": ACT, "type": "rule",
                             "name": "Khách xem web", "rule": {"event": "website_visitors", "retention_days": 30}})

    def approve(self, cr: str, *actors: str) -> None:
        for actor in actors:
            approve_change_request(self.repo, tenant_id=TENANT, cr_id=cr, actor_id=actor, action={}, context=fresh(),
                                   environ=self.env, now=self.clock(), stores={"write_gate": self.agate})

    def execute(self, cr: str, **kw: Any) -> Any:
        return execute_change_request(self.repo, tenant_id=TENANT, cr_id=cr, gate=self.agate, fresh_facts=fresh(),
                                      environ=self.env, now=self.clock(), draft_data=self.data,
                                      audience_source=kw.pop("source", self.source), **kw)

    def everything(self) -> str:
        return repr((self.store.rows, self.store.items, self.store.policies, self.store.evaluations,
                     [(e.action, e.before, e.after) for e in self.sink.events], self.afake.audiences,
                     self.afake.calls, self.agate.ledger.__dict__ if hasattr(self.agate, "ledger") else None))


class TestB3Normalisation(unittest.TestCase):
    def test_normalise_and_hash(self) -> None:
        self.assertEqual(au.normalize_email("  FAKE.A@Example.Invalid "), "fake.a@example.invalid")
        self.assertEqual(au.normalize_phone("0900 000 012"), "84900000012")
        self.assertEqual(au.normalize_phone("+84-900-000-012"), "84900000012")
        self.assertEqual(au.normalize_name(" Nguyễn, Văn. "), "nguyễn văn")
        self.assertIsNone(au.normalize_email("not-an-email"))
        hashed, errors = au.hash_rows([{"email": "FAKE.A@example.invalid"}, {"email": "bad"}, {"first_name": "X"}])
        self.assertEqual(hashed, [{"email": hashlib.sha256(b"fake.a@example.invalid").hexdigest()}])
        self.assertEqual(errors, [{"row": 1, "error": "email_invalid"}, {"row": 2, "error": "row_no_identifier"}])
        self.assertNotIn("bad", repr(errors))
        self.assertEqual(au.list_digest(hashed), au.list_digest(list(reversed(hashed))))


class TestB3Audiences(AudienceBase):
    def test_rule_and_lookalike_are_r1_and_need_people(self) -> None:
        out = self.rule()
        self.assertEqual((out["action"], out["risk_level"], out["status"]), ("create_audience_rule", "R1",
                                                                             "PENDING_APPROVAL"), out)
        self.assertEqual(self.rule()["cr_id"], out["cr_id"])
        look = self.request({"idempotency_key": "look-1", "client_id": CLIENT, "ad_account_id": ACT, "type": "lookalike",
                             "name": "LAL", "lookalike": {"source_audience_id": out["audience_id"], "country": "VN",
                                                          "ratio": 0.01}})
        self.assertEqual((look["action"], look["risk_level"]), ("create_lookalike", "R1"))
        self.assertEqual(self.row(look["cr_id"])["change_type"], "create_adset")

    def test_lookalike_refused_for_sac_or_unknown(self) -> None:
        base = self.rule()
        for config in (trusted(sac_categories=["HOUSING"]), trusted(loaded=False)):
            self.data.trusted_configs[(TENANT, CLIENT)] = config
            with self.subTest(config=config.sac_categories):
                with self.assertRaises(au.AudienceError) as caught:
                    self.request({"idempotency_key": f"lal-{config.loaded}", "client_id": CLIENT, "ad_account_id": ACT,
                                  "type": "lookalike", "name": "LAL",
                                  "lookalike": {"source_audience_id": base["audience_id"], "country": "VN",
                                                "ratio": 0.02}})
                self.assertEqual(caught.exception.code, "audience_lookalike_sac_restricted")

    def test_crm_list_needs_consent_and_is_r3(self) -> None:
        with self.assertRaises(au.AudienceError) as caught:
            self.request({"idempotency_key": "crm-x", "client_id": CLIENT, "ad_account_id": ACT, "type": "crm_list",
                          "name": "x", "source_ref": "list-1", "consent_id": "consent:nope"})
        self.assertEqual(caught.exception.code, "audience_consent_missing")
        self.assertEqual(self.store.rows, {})
        out = self.crm()
        self.assertEqual((out["action"], out["risk_level"], out["row_count"]), ("customer_list_upload", "R3", 3), out)
        self.assertEqual(out["status"], "PENDING_APPROVAL")
        look = self.request({"idempotency_key": "lal-crm", "client_id": CLIENT, "ad_account_id": ACT,
                             "type": "lookalike", "name": "LAL CRM",
                             "lookalike": {"source_audience_id": out["audience_id"], "country": "VN", "ratio": 0.01}})
        self.assertEqual((look["action"], look["risk_level"]), ("customer_list_upload", "R3"))

    def test_invalid_list_reports_rows_not_values(self) -> None:
        source = au.MemoryListSource({"bad": [{"email": CANARY_EMAIL}, {"email": "FAKE-not-an-email"}]})
        with self.assertRaises(au.AudienceError) as caught:
            self.request({"idempotency_key": "crm-bad", "client_id": CLIENT, "ad_account_id": ACT, "type": "crm_list",
                          "name": "x", "source_ref": "bad", "consent_id": self.consent()}, source=source)
        self.assertEqual(caught.exception.extra["errors"], [{"row": 1, "error": "email_invalid"}])
        self.assertNotIn("FAKE-not-an-email", repr(caught.exception.extra))

    def test_file_source_stays_under_the_root(self) -> None:
        root = tempfile.mkdtemp(prefix="d12-list-")
        self.addCleanup(shutil.rmtree, root, True)
        with open(os.path.join(root, "ok.csv"), "w", encoding="utf-8") as handle:
            handle.write("email,phone\nFAKE.file@example.invalid,0900000099\n")
        source = au.FileListSource({au.ROOT_ENV: root})
        self.assertEqual(len(source.read("ok.csv")), 1)
        for ref, code in (("../etc/passwd", "audience_path_invalid"), ("https://x.invalid/a.csv", "audience_path_invalid"),
                          ("/etc/hosts", "audience_path_outside_root"), ("missing.csv", "audience_source_missing")):
            with self.subTest(ref=ref):
                with self.assertRaises(au.AudienceError) as caught:
                    source.read(ref)
                self.assertEqual(caught.exception.code, code)
        with self.assertRaises(au.AudienceError) as caught:
            au.FileListSource({}).read("ok.csv")
        self.assertEqual(caught.exception.code, "audience_list_root_missing")

    def test_two_approvers_then_one_fake_create_without_pii(self) -> None:
        out = self.crm()
        cr = out["cr_id"]
        self.approve(cr, "m2")
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")
        self.approve(cr, "p1")
        self.assertEqual(self.row(cr)["status"], "SCHEDULED")
        result = self.execute(cr)
        self.assertEqual((result.status, result.states[-1]), ("SUCCESS", "SUCCESS"), result)
        self.assertEqual(len(self.afake.calls), 1)
        self.assertEqual(self.afake.calls[0][2], 3)
        self.assertTrue(self.afake.token_seen)
        meta_id = self.row(cr)["meta_response"]["audience"]["meta_audience_id"]
        self.assertTrue(meta_id.startswith("aud_fake_"))
        self.assertEqual(self.execute(cr).replayed, True)
        self.assertEqual(len(self.afake.calls), 1)
        with self.repo.unit(TENANT) as unit:
            self.assertEqual(au.get_audience(unit, out["audience_id"])["meta_audience_id"], meta_id)
        text = self.everything()
        for canary in (CANARY_EMAIL, CANARY_EMAIL.lower(), CANARY_PHONE, "84900000012", CANARY_NAME,
                       CANARY_NAME.lower(), hashlib.sha256(CANARY_EMAIL.lower().encode()).hexdigest(), self.token):
            self.assertNotIn(canary, text)

    def test_changed_list_and_read_only_token_do_not_send(self) -> None:
        cr = self.crm()["cr_id"]
        self.approve(cr, "m2", "p1")
        changed = au.MemoryListSource({"list-1": FAKE_LIST[:1]})
        self.assertEqual(self.execute(cr, source=changed).reason, "audience_list_changed")
        self.assertEqual(self.afake.calls, [])
        cr2 = self.crm("crm-2")["cr_id"]
        self.approve(cr2, "m2", "p1")
        self.data.accounts[(TENANT, CLIENT, ACT)]["token_scopes"] = ["ads_read"]
        held = self.execute(cr2)
        self.assertEqual((held.status, held.reason), ("ON_HOLD", "token_not_write_capable"))
        self.assertEqual(self.afake.calls, [])

    def test_draft_gate_is_refused_and_tenant_b_sees_nothing(self) -> None:
        cr = self.rule()["cr_id"]
        self.approve(cr, "p1")
        with self.assertRaises(au.AudienceError) as caught:
            execute_change_request(self.repo, tenant_id=TENANT, cr_id=cr, gate=self.gate, fresh_facts=fresh(),
                                   environ=self.env, now=self.clock(), draft_data=self.data)
        self.assertEqual(caught.exception.code, "write_transport_not_allowed")
        with self.repo.unit(OTHER) as unit:
            self.assertEqual(au.list_audiences(unit), [])
        with self.repo.unit(TENANT) as unit:
            self.assertEqual(au.list_audiences(unit, client_ids=[str(uuid.uuid4())]), [])
            self.assertEqual(len(au.list_audiences(unit, client_ids=[CLIENT])), 1)


def adset(adset_id: str = "as-1", status: str = "SUCCESS", **kw: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "adset_id": adset_id, "learning_status": status,
        "arms": [{"ad_id": f"{adset_id}-ad1", "labels": LABELS, "impressions": 9000, "successes": 90,
                  "frequency_7d": 1.2},
                 {"ad_id": f"{adset_id}-ad2", "labels": LABELS, "impressions": 9000, "successes": 40,
                  "frequency_7d": 3.5},
                 {"ad_id": f"{adset_id}-ad3", "labels": LABELS, "impressions": 100, "successes": 1}],
        "candidates": [{"creative_submission_id": f"cs-{n}", "labels": {**LABELS, "hook": f"h{n}"}} for n in (2, 3, 4)]}
    base.update(kw)
    return base


BANDIT_PARAMS = {"creative_bandit.algorithm": "thompson_sampling", "creative_bandit.max_new_ads_per_batch": 2,
                 "creative_bandit.max_explore_share": 0.4, "creative_bandit.min_impressions_per_arm": 5000,
                 "PB-03.frequency_7d": 3.0, "change_batching.window_days": 7,
                 "learning.cooldown_days_after_significant_edit": 7}


class TestB4BanditCore(unittest.TestCase):
    def test_same_seed_same_result_and_seed_required(self) -> None:
        runs = [cb.decide_batch([adset(), adset("as-2")], BANDIT_PARAMS, seed=42, now=DAY) for _ in range(2)]
        self.assertEqual(runs[0], runs[1])
        self.assertEqual(runs[0]["seed"], 42)
        for seed in (None, -1, 1.5, True, "7", 2 ** 63):
            with self.subTest(seed=seed):
                with self.assertRaises(cb.BanditError) as caught:
                    cb.decide_batch([adset()], BANDIT_PARAMS, seed=seed, now=DAY)
                self.assertEqual(caught.exception.code, "bandit_seed_required")
        with self.assertRaises(cb.BanditError) as caught:
            cb.decide_batch([adset()], {**BANDIT_PARAMS, "creative_bandit.algorithm": "llm"}, seed=1, now=DAY)
        self.assertEqual(caught.exception.code, "bandit_algorithm_unsupported")

    def test_skips(self) -> None:
        cases = [(adset(status="LEARNING"), "bandit_skip_learning"), (adset(status="FAIL"), "bandit_skip_learning"),
                 (adset(status="LEARNING_LIMITED"), "bandit_skip_learning"),
                 (adset(status="UNKNOWN"), "bandit_skip_unknown_learning"),
                 (adset(status=None), "bandit_skip_unknown_learning"),
                 (adset(status="weird"), "bandit_skip_unknown_learning"),
                 (adset(cooldown_until=DAY + timedelta(hours=1)), "bandit_skip_cooldown"),
                 (adset(last_significant_edit_at=DAY - timedelta(days=2)), "bandit_skip_cooldown"),
                 (adset(arms=[]), "bandit_skip_no_ads"),
                 (adset(arms=[{"ad_id": "x", "labels": LABELS, "impressions": 10, "successes": 1}]),
                  "bandit_skip_min_impressions")]
        for case, code in cases:
            with self.subTest(code=code, status=case.get("learning_status")):
                out = cb.decide_batch([case], BANDIT_PARAMS, seed=1, now=DAY)["decisions"][0]
                self.assertEqual(out["skipped"], code)
                self.assertEqual((out["pauses"], out["new_creatives"]), ([], []))
        window = cb.decide_batch([adset()], BANDIT_PARAMS, seed=1, now=DAY,
                                 last_batches={"as-1": DAY - timedelta(days=3)})["decisions"][0]
        self.assertEqual(window["skipped"], "bandit_skip_batch_window")
        later = cb.decide_batch([adset()], BANDIT_PARAMS, seed=1, now=DAY,
                                last_batches={"as-1": DAY - timedelta(days=8)})["decisions"][0]
        self.assertIsNone(later["skipped"])

    def test_decisions_respect_min_impressions_and_pb03(self) -> None:
        out = cb.decide_batch([adset()], BANDIT_PARAMS, seed=3, now=DAY)["decisions"][0]
        self.assertEqual(out["champion"], "as-1-ad1")
        self.assertEqual(out["undecided"], ["as-1-ad3"])
        self.assertEqual([p["ad_id"] for p in out["pauses"]], ["as-1-ad2"])
        self.assertEqual(out["pauses"][0]["reasons"], ["pb03_frequency"])
        self.assertIn("học lại", out["pauses"][0]["note"])
        self.assertTrue(all(c["status"] == "PAUSED" for c in out["new_creatives"]))
        self.assertTrue(out["batched"])

    def test_params_unset_means_no_new_creative(self) -> None:
        for key in ("creative_bandit.max_new_ads_per_batch", "creative_bandit.max_explore_share"):
            with self.subTest(unset=key):
                params = {**BANDIT_PARAMS, key: None}
                out = cb.decide_batch([adset()], params, seed=5, now=DAY)["decisions"][0]
                self.assertEqual(out["new_creatives"], [])
                self.assertIn("bandit_params_unset", out["notes"])
        defaults = resolve_policy_params(tenant_id=TENANT)
        out = cb.decide_batch([adset()], defaults, seed=5, now=DAY)["decisions"][0]
        self.assertEqual((out["new_creatives"], out["notes"]), ([], ["bandit_params_unset"]))

    def test_explore_share_property_over_many_seeds(self) -> None:
        for seed in range(300):
            rng = random.Random(seed)
            kept = rng.randint(0, 8)
            max_new = rng.randint(0, 5)
            share = rng.choice([0, 0.1, 0.2, 0.25, 1 / 3, 0.5, 0.75, 1])
            n = cb.max_new_allowed(kept, max_new, share)
            assert n is not None
            self.assertLessEqual(n, max_new)
            if n:
                self.assertLessEqual(Fraction(n, kept + n), Fraction(str(share)))
            if n < max_new:
                self.assertGreater(Fraction(n + 1, kept + n + 1), Fraction(str(share)))
            arms = [{"ad_id": f"a{i}", "labels": LABELS, "impressions": 6000, "successes": rng.randint(0, 100)}
                    for i in range(max(kept, 1))]
            cands = [{"creative_submission_id": f"c{i}", "labels": {**LABELS, "cta": f"x{i}"}} for i in range(6)]
            params = {**BANDIT_PARAMS, "creative_bandit.max_new_ads_per_batch": max_new,
                      "creative_bandit.max_explore_share": share, "PB-03.frequency_7d": None}
            out = cb.decide_batch([adset(arms=arms, candidates=cands)], params, seed=seed, now=DAY)["decisions"][0]
            new = len(out["new_creatives"])
            self.assertLessEqual(new, max_new)
            if new:
                self.assertLessEqual(Fraction(new, len(arms) - len(out["pauses"]) + new), Fraction(str(share)))

    def test_one_variable_per_batch(self) -> None:
        bad = [[{"creative_submission_id": "c1", "labels": {**LABELS, "hook": "h2", "cta": "c2"}}],
               [{"creative_submission_id": "c1", "labels": {**LABELS, "hook": "h2"}},
                {"creative_submission_id": "c2", "labels": {**LABELS, "cta": "c2"}}],
               [{"creative_submission_id": "c1", "labels": dict(LABELS)}],
               [{"creative_submission_id": "c1", "labels": {"hook": "h2"}}]]
        for cands in bad:
            with self.subTest(cands=cands):
                out = cb.decide_batch([adset(candidates=cands)], BANDIT_PARAMS, seed=1, now=DAY)["decisions"][0]
                self.assertEqual((out["skipped"], out["pauses"], out["new_creatives"]),
                                 ("bandit_one_variable_violation", [], []))
        ok = cb.decide_batch([adset()], BANDIT_PARAMS, seed=1, now=DAY)["decisions"][0]
        self.assertEqual({c["varied_label"] for c in ok["new_creatives"]}, {"hook"})


class TestB4BanditRun(DraftBase):
    def setUp(self) -> None:
        super().setUp()
        self.env[BANDIT] = "1"

    def run_once(self, key: str, adsets: list[dict[str, Any]], **kw: Any) -> dict[str, Any]:
        spec_ = {"idempotency_key": key, "client_id": CLIENT, "ad_account_id": ACT, "seed": kw.pop("seed", 11),
                 "adsets": [{"adset_id": a["adset_id"]} for a in adsets]}
        by_id = {a["adset_id"]: a for a in adsets}
        return cb.run_bandit(self.repo, self.data, tenant_id=TENANT, actor=kw.pop("actor", "m1"), spec=spec_,
                             inputs=lambda unit, specs, now: [by_id[s["adset_id"]] for s in specs],
                             params=BANDIT_PARAMS, facts=lambda r, i: fresh(), stores={"write_gate": self.gate},
                             environ=self.env, now=self.clock(), **kw)

    def test_pause_crs_need_people_and_run_is_recorded(self) -> None:
        out = self.run_once("run-1", [adset(), adset("as-2", status="LEARNING")])
        self.assertEqual(len(out["crs"]), 1)
        cr = out["crs"][0]["cr_id"]
        row = self.row(cr)
        self.assertEqual((row["action"], row["source"], row["diff"]["proposed_by"]), ("pause_ad", "human",
                                                                                      "creative_bandit"))
        self.assertIn(out["crs"][0]["status"], ("PENDING_APPROVAL", "REJECTED_BY_POLICY"))
        self.assertNotIn(row["status"], ("SCHEDULED", "EXECUTING", "SUCCESS"))
        self.assertEqual([d["skipped"] for d in out["decisions"]], [None, "bandit_skip_learning"])
        self.assertTrue(out["proposals_only"])
        self.assertFalse([c for d in out["decisions"] for c in d["new_creatives"] if c["status"] != "PAUSED"])
        self.assertEqual(self.gate.calls if hasattr(self.gate, "calls") else [], [])
        self.assertEqual(self.fake.calls, [])
        with self.repo.unit(TENANT) as unit:
            stored = cb.get_run(unit, out["run_id"])
        self.assertEqual((stored["seed"], stored["crs"]), (11, out["crs"]))
        self.assertTrue(self.run_once("run-1", [adset()])["replayed"])
        again = self.run_once("run-2", [adset()])
        self.assertEqual(again["decisions"][0]["skipped"], "bandit_skip_batch_window")
        self.clock.advance(days=8)
        later = self.run_once("run-3", [adset()])
        self.assertIsNone(later["decisions"][0]["skipped"])

    def test_invalid_runs(self) -> None:
        for spec_, code in (({"idempotency_key": "k", "client_id": CLIENT, "ad_account_id": ACT, "adsets": [{}]},
                             "bandit_seed_required"),
                            ({"idempotency_key": "k", "client_id": CLIENT, "ad_account_id": ACT, "seed": 1,
                              "adsets": [{"adset_id": "a", "status": "ACTIVE"}]}, "bandit_invalid"),
                            ({"idempotency_key": "k", "client_id": CLIENT, "ad_account_id": ACT, "seed": 1,
                              "adsets": [{"adset_id": "a"}], "params": {}}, "bandit_invalid"),
                            ({"idempotency_key": "k", "client_id": CLIENT, "ad_account_id": "act_other", "seed": 1,
                              "adsets": [{"adset_id": "a"}]}, "ad_account_not_in_client")):
            with self.subTest(code=code):
                with self.assertRaises(cb.BanditError) as caught:
                    cb.run_bandit(self.repo, self.data, tenant_id=TENANT, actor="m1", spec=spec_,
                                  inputs=lambda unit, specs, now: [], params=BANDIT_PARAMS, environ=self.env,
                                  now=self.clock())
                self.assertEqual(caught.exception.code, code)
        self.assertEqual((self.store.rows, self.store.policies), ({}, []))


# --- Part C1: cr_api routes -----------------------------------------------------------------------------------------

D12_ROUTES = ("experiment.create", "experiment.start", "experiment.stop", "experiment.detail", "experiment.list",
              "audience.consent", "audience.create", "audience.refresh", "audience.detail", "audience.list",
              "bandit.run", "bandit.detail")
FORGED = ("actor", "tenant_id", "role", "status", "risk_level", "autonomy_level", "grant", "params")


class GrowthApiBase(DraftApiBase):
    def setUp(self) -> None:
        super().setUp()
        self.env.update({name: "1" for name in D12_FLAGS})
        self.deps.audience_source = au.MemoryListSource({"list-1": FAKE_LIST})
        self.adsets = {"as-g1": adset("as-g1"), "as-g2": adset("as-g2"), "as-learn": adset("as-learn", "LEARNING")}
        self.deps.bandit_inputs = lambda unit, specs, now: [self.adsets[s["adset_id"]] for s in specs]
        self.store.role_assignments.append((TENANT, "m2", "media_buyer"))
        self.store.policies.append((TENANT, PolicyDocument(
            id=str(uuid.uuid4()), scope="tenant", scope_id=None, version=1, active=True, created_at=DAY,
            document={**PARAMS, **{k: v for k, v in BANDIT_PARAMS.items() if k.startswith("creative_bandit.")}})))

    def experiment(self, **kw: Any) -> str:
        status, body = self.api("POST", "/experiments", exp_spec(**kw))
        self.assertEqual(status, 200, body)
        return body["experiment_id"]


class TestC1Routes(GrowthApiBase):
    def test_route_table_flags_and_roles(self) -> None:
        routes = {r.name: r for r in ROUTES}
        flags = {"experiment": ("experiments",), "audience": ("audiences",), "bandit": ("bandit",)}
        for name in D12_ROUTES:
            route = routes[name]
            with self.subTest(route=name):
                self.assertEqual(route.flags[0], flags[name.split(".")[0]][0])
                self.assertEqual("cr_core" in route.flags, name in ("audience.create", "audience.refresh", "bandit.run"))
                expected = VIEW if name.endswith((".detail", ".list")) else ADMIN if name == "audience.consent" else DECIDE
                self.assertEqual(route.roles, expected)
                self.assertEqual(route.kind, "staff")

    def test_each_flag_off_is_404_before_the_database(self) -> None:
        for flag, code, path in ((EXPERIMENTS, "gd3_experiments_disabled", "/experiments"),
                                 (AUDIENCES, "gd3_audiences_disabled", "/audiences"),
                                 (BANDIT, "gd3_bandit_disabled", f"/bandit/runs/{uuid.uuid4()}")):
            with self.subTest(flag=flag):
                deps = Deps(repo=None, environ={k: v for k, v in self.env.items() if k != flag})
                who = Identity(tenant=TENANT, actor="m1", kind="staff", request_id="req-off")
                self.assertEqual(dispatch(deps, who, "GET", path, {}, b""), (404, {"error": code}))

    def test_forged_keys_roles_and_scope(self) -> None:
        for key in FORGED:
            with self.subTest(key=key):
                status, body = self.api("POST", "/experiments", {**exp_spec(), key: "x"})
                self.assertEqual((status, body["error"]), (400, "unknown_fields"))
                self.assertEqual(self.api("POST", "/bandit/runs", {"client_id": CLIENT, key: 1})[1]["error"],
                                 "unknown_fields")
        self.assertEqual(self.api("POST", "/experiments", exp_spec(), actor="x1"), (403, {"error": "role_forbidden"}))
        self.assertEqual(self.api("POST", "/audiences/consents", {"client_id": CLIENT, "ad_account_id": ACT,
                                                                  "reference": "HĐ"}, actor="m1")[0], 403)
        self.assertEqual(self.api("POST", "/experiments", exp_spec(), scope=frozenset())[1]["error"],
                         "client_scope_denied")
        exp_id = self.experiment()
        self.assertEqual(self.api("GET", f"/experiments/{exp_id}", actor="x1")[0], 200)
        self.assertEqual(self.api("GET", f"/experiments/{exp_id}", scope=frozenset())[0], 403)
        self.assertEqual(self.api("GET", f"/experiments/{exp_id}", tenant=OTHER)[0], 403)
        self.assertEqual(self.api("GET", "/experiments", scope=frozenset())[1]["items"], [])
        who = Identity(tenant=TENANT, actor="c1", kind="client", request_id="req-client", client=CLIENT)
        self.assertEqual(dispatch(self.deps, who, "GET", "/experiments", {}, b"")[0], 404)
        self.assertEqual(self.store.rows, {})

    def test_tenant_b_gets_404(self) -> None:
        self.store.role_assignments.append((OTHER, "m1", "media_buyer"))
        exp_id = self.experiment()
        self.assertEqual(self.api("GET", f"/experiments/{exp_id}", tenant=OTHER), (404, {"error": "not_found"}))
        self.assertEqual(self.api("POST", f"/experiments/{exp_id}/start", tenant=OTHER)[0], 404)
        self.assertEqual(self.api("GET", "/experiments", tenant=OTHER)[1]["items"], [])

    def test_ab_start_locks_and_stop_unlocks_with_audit(self) -> None:
        exp_id = self.experiment()
        self.sink.events.clear()
        status, body = self.api("POST", f"/experiments/{exp_id}/start", rid="req-d12-start")
        self.assertEqual((status, body["status"]), (200, "RUNNING"), body)
        event = [e for e in self.sink.events if e.action == "gd3_api.experiment.start"][0]
        self.assertEqual((event.request_id, event.object_ref), ("req-d12-start", exp_id))
        cr = self.create([ChangeItem("adset", "as-1", 100, 95)], key="api-lock", source="human", submitted_by="m1")
        run_policy_check_server(self.repo, tenant_id=TENANT, cr_id=cr, fresh_facts=fresh(),
                                stores={"write_gate": self.gate}, environ=self.env, now=self.clock())
        self.assertEqual(self.row(cr)["status"], "REJECTED_BY_POLICY")
        self.assertEqual(self.api("POST", f"/experiments/{exp_id}/stop", {})[1]["error"], "reason_required")
        status, body = self.api("POST", f"/experiments/{exp_id}/stop", {"reason": "FAKE dừng"})
        self.assertEqual((status, body["status"]), (200, "ENDED"), body)
        cr2 = self.create([ChangeItem("adset", "as-1", 100, 95)], key="api-free", source="human", submitted_by="m1")
        run_policy_check_server(self.repo, tenant_id=TENANT, cr_id=cr2, fresh_facts=fresh(),
                                stores={"write_gate": self.gate}, environ=self.env, now=self.clock())
        self.assertNotEqual(self.row(cr2)["status"], "REJECTED_BY_POLICY")

    def test_start_needs_policy_live(self) -> None:
        exp_id = self.experiment()
        self.env.pop("PTT_META_AGENT_POLICY_LIVE_ENABLED")
        self.assertEqual(self.api("POST", f"/experiments/{exp_id}/start"), (404, {"error": "policy_live_required"}))

    def test_crm_list_via_api_is_r3_and_has_no_pii(self) -> None:
        self.sink.events.clear()
        status, consent = self.api("POST", "/audiences/consents", {"client_id": CLIENT, "ad_account_id": ACT,
                                                                   "reference": "HĐ-FAKE-API"}, actor="a1")
        self.assertEqual(status, 200, consent)
        spec_ = {"idempotency_key": "api-crm", "client_id": CLIENT, "ad_account_id": ACT, "type": "crm_list",
                 "name": "FAKE", "source_ref": "list-1", "consent_id": consent["consent_id"]}
        status, body = self.api("POST", "/audiences", spec_, actor="a1", rid="req-d12-aud")
        self.assertEqual((status, body["risk_level"], body["action"], body["status"]),
                         (200, "R3", "customer_list_upload", "PENDING_APPROVAL"), body)
        self.assertEqual(self.api("POST", "/audiences", spec_, actor="a1")[1]["cr_id"], body["cr_id"])
        status, view = self.api("GET", f"/audiences/{body['audience_id']}", actor="x1")
        self.assertEqual((status, view["audience"]["list"]["row_count"]), (200, 3))
        self.assertEqual(len(self.api("GET", "/audiences")[1]["items"]), 1)
        refresh = f"/audiences/{body['audience_id']}/refresh"
        self.assertEqual(self.api("POST", refresh, {"idempotency_key": "api-crm-2"}), (409, {"error": "object_locked"}))
        self.walk(body["cr_id"], "CANCELLED")
        status, again = self.api("POST", refresh, {"idempotency_key": "api-crm-2"})
        self.assertEqual((status, again["action"]), (200, "customer_list_upload"), again)
        self.assertEqual(self.api("POST", "/audiences", {**spec_, "idempotency_key": "x", "consent_id": "consent:no"},
                                  actor="a1")[1]["error"], "audience_consent_missing")
        event = [e for e in self.sink.events if e.action == "gd3_api.audience.create"][0]
        self.assertEqual((event.request_id, event.after["risk_level"]), ("req-d12-aud", "R3"))
        text = repr((self.store.rows, self.store.items, self.store.policies, self.store.evaluations, view,
                     [(e.action, e.before, e.after) for e in self.sink.events]))
        for canary in (CANARY_EMAIL, CANARY_EMAIL.lower(), CANARY_PHONE, "84900000012", CANARY_NAME):
            self.assertNotIn(canary, text)

    def test_bandit_run_via_api(self) -> None:
        body = {"idempotency_key": "api-b1", "client_id": CLIENT, "ad_account_id": ACT, "seed": 77,
                "adsets": [{"adset_id": "as-g1"}, {"adset_id": "as-learn"}]}
        status, out = self.api("POST", "/bandit/runs", body)
        self.assertEqual(status, 200, out)
        self.assertEqual({d["adset_id"]: d["skipped"] for d in out["decisions"]},
                         {"as-g1": None, "as-learn": "bandit_skip_learning"})
        self.assertEqual(self.api("POST", "/bandit/runs", body)[1]["replayed"], True)
        status, other = self.api("POST", "/bandit/runs", {**body, "idempotency_key": "api-b2",
                                                          "adsets": [{"adset_id": "as-g2"}, {"adset_id": "as-learn"}]})
        self.assertEqual([d["prob_best"] for d in other["decisions"] if d["adset_id"] == "as-g2"],
                         [{k.replace("as-g1", "as-g2"): v for k, v in out["decisions"][0]["prob_best"].items()}])
        self.assertEqual(self.api("POST", "/bandit/runs", {**body, "idempotency_key": "x", "seed": None})[1]["error"],
                         "bandit_seed_required")
        status, view = self.api("GET", f"/bandit/runs/{out['run_id']}", actor="x1")
        self.assertEqual((status, view["run"]["seed"]), (200, 77))
        self.assertEqual(self.api("POST", "/bandit/runs", body, actor="x1")[0], 403)
        self.assertTrue(all(self.row(c["cr_id"])["status"] in ("PENDING_APPROVAL", "REJECTED_BY_POLICY")
                            for c in out["crs"]))


if __name__ == "__main__":
    unittest.main()
