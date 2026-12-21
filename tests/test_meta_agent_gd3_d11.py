"""GĐ3 D11 (no DB): server-side facts for cr_api (part A1). No network, no model, no Meta."""
from __future__ import annotations

import json
import os
import shutil
import tempfile
import unittest
import uuid
from types import SimpleNamespace
from typing import Any
from unittest import mock as umock

from ptt_meta.change_requests import ChangeItem
from ptt_meta.cr_api import Deps, Identity, dispatch
from ptt_meta.cr_api_facts import DECIDE_CAP, caps_for_roles, cr_api_facts, in_client_scope, server_facts
from ptt_meta.cr_approvals import approve_change_request
from tests.meta_agent_gd3_d7_support import CLIENT, TENANT
from tests.test_meta_agent_gd3_d13_api import OTHER_CLIENT, ApiBase

ALL_ROLES = ("admin_tenant", "approver", "media_buyer", "account_manager", "client_viewer", "client_approver")


class TestFactPieces(unittest.TestCase):
    def test_caps_only_for_decide_roles(self) -> None:
        for role in ALL_ROLES:
            with self.subTest(role=role):
                expected = [DECIDE_CAP] if role in ("admin_tenant", "approver", "media_buyer") else []
                self.assertEqual(caps_for_roles([role]), expected)
        self.assertEqual(caps_for_roles([]), [])
        self.assertEqual(caps_for_roles(["account_manager", "client_viewer", "client_approver"]), [])

    def test_client_scope_fails_closed(self) -> None:
        self.assertTrue(in_client_scope("*", CLIENT))
        self.assertTrue(in_client_scope(frozenset({CLIENT.upper()}), CLIENT))
        self.assertTrue(in_client_scope([CLIENT], CLIENT.upper()))
        self.assertFalse(in_client_scope(frozenset({OTHER_CLIENT}), CLIENT))
        self.assertFalse(in_client_scope(frozenset(), CLIENT))
        self.assertFalse(in_client_scope(None, CLIENT))
        self.assertFalse(in_client_scope("all", CLIENT))
        self.assertFalse(in_client_scope("*", ""))
        self.assertFalse(in_client_scope("*", None))


class FactsApiBase(ApiBase):
    def setUp(self) -> None:
        super().setUp()
        self.deps.facts = None
        self.deps.server_facts = cr_api_facts

    def human_cr(self, risk: str = "R2") -> str:
        cr = self.create([ChangeItem("adset", f"as-{uuid.uuid4().hex[:6]}", 100, 95)], submitted_by="c1",
                         risk_level=risk, key=uuid.uuid4().hex[:8], source="human")
        self.walk(cr, "POLICY_CHECK", "PENDING_APPROVAL")
        return cr

    def facts_for(self, cr: str, actor: str, scope: Any = "*", body: dict[str, Any] | None = None) -> dict[str, Any]:
        who = Identity(tenant=TENANT, actor=actor, kind="staff", request_id="req-facts-1", client_scope=scope)
        call = SimpleNamespace(who=who, deps=self.deps, body=body or {}, query={}, now=self.clock())
        return cr_api_facts(call, self.row(cr))


class TestServerFacts(FactsApiBase):
    def test_caps_come_from_tenant_roles_never_from_the_body(self) -> None:
        cr = self.human_cr()
        forged = {"caps": [DECIDE_CAP], "in_client_scope": True, "data_age_minutes": 1, "actor": "p1"}
        self.assertEqual(self.facts_for(cr, "x1", body=forged)["caps"], [])
        self.assertEqual(self.facts_for(cr, "stranger", body=forged)["caps"], [])
        self.assertEqual(self.facts_for(cr, "p1")["caps"], [DECIDE_CAP])
        self.assertEqual(self.facts_for(cr, "m1")["caps"], [DECIDE_CAP])
        self.assertEqual(self.facts_for(cr, "a1")["caps"], [DECIDE_CAP])

    def test_client_scope_and_missing_snapshot(self) -> None:
        cr = self.human_cr()
        self.assertTrue(self.facts_for(cr, "p1", scope=frozenset({CLIENT.upper()}))["in_client_scope"])
        self.assertFalse(self.facts_for(cr, "p1", scope=frozenset({OTHER_CLIENT}))["in_client_scope"])
        self.assertFalse(self.facts_for(cr, "p1", scope=frozenset())["in_client_scope"])
        self.assertIsNone(self.facts_for(cr, "p1")["data_age_minutes"])

    def test_role_removed_mid_way_loses_the_cap(self) -> None:
        cr = self.human_cr()
        self.assertEqual(self.facts_for(cr, "p1")["caps"], [DECIDE_CAP])
        self.store.role_assignments[:] = [r for r in self.store.role_assignments if r[1] != "p1"]
        self.assertEqual(self.facts_for(cr, "p1")["caps"], [])
        status, body = self.call("POST", f"/change-requests/{cr}/approve", {})
        self.assertEqual((status, body["error"]), (403, "role_forbidden"))
        self.assertEqual(self.store.approvals, [])

    def test_tenant_b_reads_no_role_of_tenant_a(self) -> None:
        cr = self.human_cr()
        with self.repo.unit("d7000000-0000-4000-8000-00000000000b") as unit:
            facts = server_facts(unit, self.row(cr), actor="p1", client_scope="*", now=self.clock())
        self.assertEqual(facts["caps"], [])


class TestApproveWithServerFacts(FactsApiBase):
    def test_r2_approval_passes_the_cap_step_like_the_direct_call(self) -> None:
        api, twin = self.human_cr(), self.human_cr()
        status, body = self.call("POST", f"/change-requests/{api}/approve", {"comment": "ok"})
        self.assertEqual(status, 200, body)
        with self.repo.unit(TENANT) as unit:
            facts = server_facts(unit, self.row(twin), actor="p1", client_scope="*", now=self.clock())
        direct = approve_change_request(self.repo, tenant_id=TENANT, cr_id=twin, actor_id="p1", action={},
                                        context=facts, environ=self.env, now=self.clock(),
                                        stores={"kill_switch_store": self.ks, "breaker_store": self.cb,
                                                "write_gate": self.gate})
        self.assertEqual(body["states"], list(direct.states))
        self.assertEqual(body["states"][:2], ["APPROVED", "SCHEDULED"])
        self.assertEqual(self.row(api)["status"], self.row(twin)["status"])
        decisions = [e["decision"] for e in self.store.evaluations if e["cr_id"] == api]
        self.assertFalse(any("DENY" in d for d in decisions), decisions)

    def test_r3_needs_two_different_people(self) -> None:
        cr = self.human_cr("R3")
        status, first = self.call("POST", f"/change-requests/{cr}/approve", {}, actor="p1")
        self.assertEqual((status, first["status"]), (200, "PENDING_APPROVAL"))
        self.assertEqual(first["missing_steps"], [["media_buyer"]])
        status, again = self.call("POST", f"/change-requests/{cr}/approve", {}, actor="p1")
        self.assertEqual((status, again["replayed"], again["status"]), (200, True, "PENDING_APPROVAL"))
        status, second = self.call("POST", f"/change-requests/{cr}/approve", {}, actor="m1")
        self.assertEqual(status, 200, second)
        self.assertEqual(second["states"][:2], ["APPROVED", "SCHEDULED"])
        self.assertEqual(sorted(a["approver_id"] for a in self.store.approvals if a["cr_id"] == cr), ["m1", "p1"])

    def test_staff_outside_the_client_scope_and_forged_body(self) -> None:
        cr = self.human_cr()
        status, body = self.call("POST", f"/change-requests/{cr}/approve", {}, scope=frozenset({OTHER_CLIENT}))
        self.assertEqual((status, body["error"]), (403, "client_scope_denied"))
        for key in ("caps", "in_client_scope", "data_age_minutes", "actor", "tenant_id", "role"):
            with self.subTest(field=key):
                status, body = self.call("POST", f"/change-requests/{cr}/approve", {key: True})
                self.assertEqual((status, body["error"]), (400, "unknown_fields"))
        self.assertEqual([a for a in self.store.approvals if a["cr_id"] == cr], [])
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")

    def test_agent_cr_without_snapshot_stays_blocked_on_freshness(self) -> None:
        cr = self.pending_cr("R2")
        status, body = self.call("POST", f"/change-requests/{cr}/approve", {})
        self.assertEqual((status, body["error"]), (409, "approval_blocked_by_policy"))
        self.assertTrue(body["decision_code"].startswith("DENY(E_STALE_DATA)"), body)
        self.assertEqual(self.row(cr)["status"], "PENDING_APPROVAL")

    def test_kill_switch_still_holds_after_the_signature(self) -> None:
        from ptt_meta.kill_switches import activate_kill_switch

        activate_kill_switch(self.ks, tenant_id=TENANT, level="K1", scope_id=None, actor="a1", reason="test",
                             cr_repo=self.repo, environ=self.env)
        cr = self.human_cr()
        status, body = self.call("POST", f"/change-requests/{cr}/approve", {})
        self.assertEqual(status, 200, body)
        self.assertTrue(body["on_hold"])
        self.assertEqual(body["states"][-1], "ON_HOLD")

    def test_injected_facts_still_win_for_tests(self) -> None:
        cr = self.human_cr()
        deps = Deps(repo=self.repo, environ=self.env, kill_store=self.ks, breaker_store=self.cb, write_gate=self.gate,
                    facts=lambda row: {"caps": []}, server_facts=cr_api_facts, clock=self.clock)
        status, body = self.call("POST", f"/change-requests/{cr}/approve", {}, deps=deps)
        self.assertEqual((status, body["error"]), (409, "approval_blocked_by_policy"))
        self.assertTrue(json.dumps(body).count("CAP"))


# --- Part B: draft campaigns (always PAUSED), pre-flight, executor, upload, registry --------------------------------

from ptt_meta import draft_campaigns as dc  # noqa: E402
from ptt_meta.draft_gateway import (  # noqa: E402
    E_STATUS_NOT_PAUSED,
    DraftGateway,
    DraftGatewayError,
    find_non_paused,
)
from ptt_meta.executor import execute_change_request  # noqa: E402
from tests.meta_agent_gd3_d7_support import ACT, DAY, OTHER, fresh  # noqa: E402
from tests.meta_agent_gd3_d11_support import (  # noqa: E402
    CREATIVE,
    DRAFT,
    JPEG,
    DraftBase,
    probe,
    spec,
    trusted,
)


class TestStatusScan(unittest.TestCase):
    def test_every_non_paused_shape_is_found(self) -> None:
        cases = {
            "active": {"status": "ACTIVE"},
            "archived": {"campaign": {"status": "ARCHIVED"}},
            "nested_ad": {"adsets": [{"status": "PAUSED", "ads": [{"status": "PAUSED"}, {"status": "ACTIVE"}]}]},
            "json_text": {"ad": {"creative": '{"object_story_spec": {"status": "ACTIVE"}}'}},
            "key_case": {"Status": "ACTIVE"},
            "configured": {"configured_status": "ACTIVE"},
            "effective": {"EFFECTIVE_STATUS": "ACTIVE"},
            "lower_paused": {"status": "paused"},
            "unreadable_json": {"note": '{"status": ACTIVE'},
            "none": {"status": None},
        }
        for name, payload in cases.items():
            with self.subTest(name=name):
                self.assertTrue(find_non_paused(payload), payload)
        self.assertEqual(find_non_paused({"adsets": [{"ads": [{"status": "ACTIVE"}]}]}), ["$.adsets[0].ads[0].status"])
        self.assertEqual(find_non_paused({"status": "PAUSED", "ad": {"status": "PAUSED"}}), [])

    def test_policy_create_paused_checks_nested_statuses(self) -> None:
        from ptt_meta.meta_policy import _step_matrix

        self.assertEqual(_step_matrix({"code": "create_draft", "status": "ACTIVE"})["result"], "FAIL")
        nested = {"code": "create_draft", "draft": {"adset": {"status": "PAUSED"}, "ad": {"status": "ACTIVE"}}}
        self.assertEqual(_step_matrix(nested)["rule_id"], "CREATE_PAUSED")
        self.assertEqual(_step_matrix(nested)["result"], "FAIL")
        ok = {"code": "create_draft", "draft": {"adset": {"status": "PAUSED"}, "ad": {"status": "PAUSED"}}}
        self.assertEqual(_step_matrix(ok)["result"], "PASS")


class TestDraftFlagOff(DraftBase):
    def test_off_keeps_the_old_stubs_and_writes_nothing(self) -> None:
        from ptt_meta.change_requests import ChangeRequestError, change_type_for
        from ptt_meta.creative_upload import upload_creative_link

        env = {k: v for k, v in self.env.items() if k != DRAFT}
        with self.assertRaises(dc.DraftError) as caught:
            dc.create_draft_request(self.repo, self.data, tenant_id=TENANT, actor="m1", spec=spec(), environ=env)
        self.assertEqual(caught.exception.code, "draft_campaigns_disabled")
        with self.assertRaises(ChangeRequestError):
            change_type_for("create_draft", env)
        self.assertEqual(change_type_for("create_draft", self.env), "create_campaign")
        old = upload_creative_link(client_id=CLIENT, creative_submission_id=CREATIVE, external_account_id=ACT,
                                   stub=True)
        self.assertEqual(old, upload_creative_link(client_id=CLIENT, creative_submission_id=CREATIVE,
                                                   external_account_id=ACT, environ=env, stub=True))
        self.assertTrue(old["stub"])
        with self.assertRaises(DraftGatewayError):
            DraftGateway(self.gate, environ=env).create(tenant_id=TENANT, ad_account_id=ACT, client_id=CLIENT,
                                                        level="campaign", payload={"status": "PAUSED"},
                                                        meta_call_key="k", actor="m1")
        self.assertEqual((self.store.rows, self.fake.calls, self.data.checks), ({}, [], []))

    def test_gateway_refuses_a_real_transport(self) -> None:
        with self.assertRaises(DraftGatewayError) as caught:
            DraftGateway(self.new_gate(), environ=self.env)
        self.assertEqual(caught.exception.code, "write_transport_not_allowed")


class DraftFlow(DraftBase):
    def create(self, given: dict[str, Any] | None = None, **kw: Any) -> dc.DraftCreateResult:  # type: ignore[override]
        return dc.create_draft_request(self.repo, self.data, tenant_id=kw.pop("tenant", TENANT), actor="m1",
                                       spec=given or spec(), request_id="req-d11", facts=fresh(), environ=self.env,
                                       now=DAY, **kw)

    def approved(self, given: dict[str, Any] | None = None) -> str:
        out = self.create(given)
        self.assertTrue(out.ok, out)
        self.assertEqual(out.status, "PENDING_APPROVAL")
        self.walk(out.cr_id, "APPROVED", "SCHEDULED")
        return str(out.cr_id)

    def execute(self, cr: str, **kw: Any) -> Any:
        return execute_change_request(self.repo, tenant_id=TENANT, cr_id=cr, gate=kw.pop("gate", self.gate),
                                      fresh_facts=fresh(), environ=self.env, now=kw.pop("now", DAY),
                                      draft_data=self.data, **kw)


class TestDraftCreate(DraftFlow):
    def test_three_paused_objects_and_a_link(self) -> None:
        cr = self.approved()
        out = self.execute(cr)
        self.assertEqual(out.status, "SUCCESS", out)
        objects = self.fake.created()
        self.assertEqual(sorted(o["level"] for o in objects), ["ad", "adset", "campaign", "creative"])
        self.assertEqual({o["status"] for o in objects if o["level"] != "creative"}, {"PAUSED"})
        created = self.row(cr)["meta_response"]["draft"]
        self.assertEqual(created["status"], "PAUSED")
        self.assertTrue(created["image_hash"].startswith("fakehash_"))
        self.assertEqual(set(created) >= {"campaign_id", "adset_id", "ad_id", "creative_id", "link_id"}, True)
        keys = [k for k, _ in self.fake.calls]
        self.assertEqual(len(set(keys)), 4)
        self.assertEqual(len(self.data.link_rows), 1)
        self.assertEqual(self.data.link_rows[0]["link_source"], "campaign_write")
        self.assertTrue(self.fake.token_seen)
        self.assertEqual({i["status"] for i in self.items(cr)}, {"applied"})
        self.assertIsNone(self.row(cr).get("undo_until"))
        self.assert_no_token()

    def test_code_sets_paused_and_sac_ignoring_the_caller(self) -> None:
        out = self.create(spec(special_ad_categories=["HOUSING"]))
        self.assertEqual((out.ok, out.error), (False, "draft_invalid"))
        self.assertIn("special_ad_categories_not_allowed", out.errors)
        cr = self.approved()
        draft = self.row(cr)["diff"]["draft"]
        self.assertEqual([draft[k]["status"] for k in ("campaign", "adset", "ad")], ["PAUSED"] * 3)
        self.assertEqual(draft["campaign"]["special_ad_categories"], [])
        self.data.trusted_configs[(TENANT, CLIENT)] = trusted(sac_categories=["HOUSING"], allowed_locations=["VN", "US"])
        vn_only = self.create(spec(key="draft-vn"))
        self.assertEqual(self.row(vn_only.cr_id)["diff"]["draft"]["campaign"]["special_ad_categories"], [])
        out = self.create(spec(key="draft-h", countries=["US"]))
        self.assertTrue(out.ok, out)
        self.assertEqual(out.preflight["verdict"], "WARN")
        draft = self.row(out.cr_id)["diff"]["draft"]
        self.assertEqual(draft["campaign"]["special_ad_categories"], ["HOUSING"])
        self.assertEqual(draft["campaign"]["special_ad_category_country"], ["US"])
        self.assertEqual(self.row(out.cr_id)["diff"]["sac_rule"], "restricted_country")

    def test_non_paused_requests_are_refused_and_audited(self) -> None:
        cases = {
            "active": {"status": "ACTIVE"},
            "archived": {"status": "ARCHIVED"},
            "key_case": {"Status": "ACTIVE"},
            "json_text": {"primary_text": '{"status": "ACTIVE"}'},
            "probe_nested": {"landing_probe": probe(adsets=[{"ads": [{}, {"status": "ACTIVE"}]}])},
        }
        for name, extra in cases.items():
            with self.subTest(name=name):
                self.sink.events.clear()
                out = self.create(spec(key=f"bad-{name}", **extra))
                self.assertEqual((out.ok, out.error), (False, E_STATUS_NOT_PAUSED))
                self.assertTrue(out.fields)
                event = [e for e in self.sink.events if e.action == "draft.refused"][-1]
                self.assertEqual((event.tenant_id, event.actor, event.after["request_id"]), (TENANT, "m1", "req-d11"))
                self.assertEqual(event.after["fields"], list(out.fields))
        self.assertEqual((self.store.rows, self.fake.calls, self.data.checks), ({}, [], []))

    def test_gateway_refuses_nested_status_before_the_transport(self) -> None:
        gateway = DraftGateway(self.gate, environ=self.env)
        payloads = {
            "adsets_ads": {"status": "PAUSED", "adsets": [{"status": "PAUSED", "ads": [{"status": "PAUSED"},
                                                                                          {"status": "ACTIVE"}]}]},
            "creative": {"status": "PAUSED", "creative": {"object_story_spec": '{"status":"ACTIVE"}'}},
            "missing": {"name": "x"},
        }
        for name, payload in payloads.items():
            with self.subTest(name=name):
                out = gateway.create(tenant_id=TENANT, ad_account_id=ACT, client_id=CLIENT, level="campaign",
                                     payload=payload, meta_call_key=f"k-{name}", actor="m1", request_id="r1")
                self.assertEqual((out.ok, out.error), (False, E_STATUS_NOT_PAUSED))
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(self.gate.calls, [])

    def test_readback_active_is_critical(self) -> None:
        cr = self.approved()
        self.fake.inject_fault("campaign", "returns_active")
        out = self.execute(cr)
        self.assertEqual(out.status, "PARTIAL", out)
        self.assertIn("draft_gateway.readback_not_paused", self.audit_actions())
        self.assertEqual(self.fake.created("adset"), [])
        self.assertEqual(self.row(cr)["meta_response"]["execution"]["items"]["campaign"]["error"],
                         "draft_readback_not_paused")

    def test_idempotency_same_key(self) -> None:
        first = self.create()
        again = self.create()
        self.assertEqual((again.ok, again.cr_id, again.created), (True, first.cr_id, False))
        other = self.create(spec(daily_budget=300000))
        self.assertFalse(other.ok)
        self.assertEqual(other.error, "idempotency_conflict")
        self.assertEqual(len(self.store.rows), 1)

    def test_validation_errors(self) -> None:
        cases = {
            "template_unknown": spec(template_id="nope"),
            "daily_budget_invalid": spec(daily_budget=0),
            "targeting_countries_invalid": spec(countries=["vn"]),
            "targeting_age_range_invalid": spec(age_min=40, age_max=20),
        }
        for code, given in cases.items():
            with self.subTest(code=code):
                out = self.create(given)
                self.assertIn(code, out.errors)
        self.assertEqual(self.create(spec(external_account_id="act_x")).error, "ad_account_not_in_client")
        self.data.creatives[(TENANT, CLIENT, CREATIVE)]["status"] = "pending"
        self.assertEqual(self.create().error, "creative_not_approved")
        self.assertEqual(self.store.rows, {})

    def test_budget_over_resolved_cap(self) -> None:
        from ptt_meta.policy_params import ResolvedPolicy

        capped = ResolvedPolicy(values={"new_campaign.daily_budget_r4_threshold": {"value": 100000, "currency": "VND"}},
                                sources={})
        with umock.patch("ptt_meta.policy_params.resolve_policy_params", return_value=capped):
            self.assertEqual(self.create().error, "draft_budget_over_cap")
        self.assertEqual(self.store.rows, {})


class TestPreflightAc19(DraftFlow):
    SAMPLES = {
        "forbidden_word": (spec(key="ac19-1", primary_text="Thuốc chữa khỏi bệnh"), None),
        "missing_sac": (spec(key="ac19-2"), trusted(advertiser_country=None, client_loaded=False)),
        "dead_url": (spec(key="ac19-3", landing_probe=probe(http_status=503)), None),
        "foreign_domain": (spec(key="ac19-4", landing_url="https://evil.example.com/x",
                                landing_probe=probe(url="https://evil.example.com/x")), None),
        "out_of_geo": (spec(key="ac19-5", countries=["TH"]), None),
    }

    def test_every_sample_blocks_with_zero_crs(self) -> None:
        for name, (given, config) in self.SAMPLES.items():
            with self.subTest(sample=name):
                self.data.trusted_configs[(TENANT, CLIENT)] = config or trusted()
                rows, items = len(self.store.rows), len(self.store.items)
                out = self.create(given)
                self.assertEqual((out.ok, out.error), (False, "E_PREFLIGHT_BLOCK"), out)
                self.assertTrue(out.rule_ids)
                self.assertEqual((len(self.store.rows), len(self.store.items)), (rows, items))
        self.assertEqual(self.store.rows, {})
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(len(self.data.checks), 5)
        self.assertEqual(self.audit_actions().count("draft.preflight_block"), 5)

    def test_not_run_is_a_block(self) -> None:
        with umock.patch.dict(os.environ, {"PTT_META_AGENT_PREFLIGHT_ENABLED": "0"}):
            out = self.create()
        self.assertEqual((out.error, out.rule_ids), ("E_PREFLIGHT_BLOCK", ("PREFLIGHT_NOT_RUN",)))
        self.assertEqual(self.store.rows, {})

    def test_warn_creates_a_cr_that_needs_a_person(self) -> None:
        self.data.trusted_configs[(TENANT, CLIENT)] = trusted(restricted_industries=["retail"])
        out = self.create()
        self.assertTrue(out.ok, out)
        self.assertEqual(out.preflight["verdict"], "WARN")
        self.assertEqual(out.status, "PENDING_APPROVAL")
        self.assertEqual(self.row(out.cr_id)["meta_response"]["preflight"]["verdict"], "WARN")
        self.assertEqual(self.fake.calls, [])

    def test_preflight_only_creates_nothing(self) -> None:
        out = self.create(spec(idempotency_key=None), preflight_only=True)
        self.assertTrue(out.ok, out)
        self.assertEqual(out.preflight["verdict"], "PASS")
        self.assertEqual((self.store.rows, self.fake.calls), ({}, []))


class TestDraftExecution(DraftFlow):
    def test_midway_failure_leaves_objects_paused_and_partial(self) -> None:
        cr = self.approved()
        self.fake.inject_fault("ad", "validation")
        out = self.execute(cr)
        self.assertEqual(out.status, "PARTIAL")
        created = self.row(cr)["meta_response"]["draft"]
        self.assertTrue(created["campaign_id"] and created["adset_id"])
        self.assertNotIn("ad_id", created)
        self.assertEqual({o["status"] for o in self.fake.created() if o["level"] != "creative"}, {"PAUSED"})
        self.assertEqual(self.data.link_rows, [])
        self.assertEqual(self.execute(cr).outcome, "replayed")

    def test_first_step_failure_is_failed(self) -> None:
        cr = self.approved()
        self.fake.inject_fault("creative", "validation")
        self.assertEqual(self.execute(cr).status, "FAILED")
        self.assertEqual(self.fake.created(), [])

    def test_timeout_and_5xx_are_unknown_without_retry(self) -> None:
        for fault in ("timeout", "5xx"):
            with self.subTest(fault=fault):
                cr = self.approved(spec(key=f"t-{fault}"))
                self.fake.inject_fault("adset", fault)
                before = len(self.fake.calls)
                out = self.execute(cr, now=DAY)
                self.assertEqual((out.status, out.verify_required), ("PARTIAL", True))
                adset_calls = [c for c in self.fake.calls[before:] if c[1] == "create_adset"]
                self.assertEqual(len(adset_calls), 1)
                self.assertEqual(self.row(cr)["meta_response"]["execution"]["items"]["adset"]["state"], "unknown")

    def test_kill_switches_and_breaker_stop_before_the_transport(self) -> None:
        cases = [("k0", {"PTT_META_AGENT_KILL_K0": "1"}),
                 ("kill", {"PTT_META_AGENT_KILL_SWITCH_ENABLED": "1"}),
                 ("breaker", {"PTT_META_AGENT_BREAKERS_ENABLED": "1"})]
        for name, extra in cases:
            with self.subTest(case=name):
                cr = self.approved(spec(key=f"ks-{name}"))
                self.env.update(extra)
                out = self.execute(cr)
                for key in extra:
                    self.env.pop(key)
                self.assertEqual(out.status, "ON_HOLD", out)
        self.assertEqual(self.fake.calls, [])

    def test_kill_switch_k1_in_store(self) -> None:
        from ptt_meta.kill_switches import InMemoryKillSwitchStore, activate_kill_switch

        cr = self.approved()
        self.env["PTT_META_AGENT_KILL_SWITCH_ENABLED"] = "1"
        store = InMemoryKillSwitchStore()
        activate_kill_switch(store, tenant_id=TENANT, level="K1", actor="a1", reason="test", environ=self.env)
        out = self.execute(cr, kill_switch_store=store)
        self.assertEqual(out.status, "ON_HOLD")
        self.assertEqual(self.fake.calls, [])

    def test_read_only_token_is_refused(self) -> None:
        self.data.accounts[(TENANT, CLIENT, ACT)]["token_scopes"] = ["ads_read"]
        cr = self.approved()
        out = self.execute(cr)
        self.assertEqual((out.status, out.reason), ("ON_HOLD", "token_not_write_capable"))
        self.assertEqual(self.fake.calls, [])
        self.assert_no_token()

    def test_on_hold_resumes_after_the_token_is_fixed(self) -> None:
        self.data.accounts[(TENANT, CLIENT, ACT)]["token_scopes"] = ["ads_read"]
        cr = self.approved()
        self.assertEqual(self.execute(cr).status, "ON_HOLD")
        self.data.accounts[(TENANT, CLIENT, ACT)]["token_scopes"] = ["ads_management"]
        out = self.execute(cr)
        self.assertEqual(out.status, "SUCCESS", out)

    def test_meta_response_merge_keeps_protected_keys(self) -> None:
        cr = self.approved()
        self.store.rows[(TENANT, cr)]["meta_response"] = {**self.row(cr)["meta_response"],
                                                         "cr_edits": {"x": 1}, "kill_switch_halt": {"y": 2}}
        self.execute(cr)
        meta = self.row(cr)["meta_response"]
        self.assertEqual((meta["cr_edits"], meta["kill_switch_halt"]), ({"x": 1}, {"y": 2}))

    def test_other_tenant_cannot_execute_or_read(self) -> None:
        cr = self.approved()
        from ptt_meta.executor import ExecutorError

        with self.assertRaises(ExecutorError):
            execute_change_request(self.repo, tenant_id=OTHER, cr_id=cr, gate=self.gate, fresh_facts=fresh(),
                                   environ=self.env, now=DAY, draft_data=self.data)
        self.assertIsNone(dc.get_draft(self.repo, tenant_id=OTHER, cr_id=cr))
        self.assertIsNotNone(dc.get_draft(self.repo, tenant_id=TENANT, cr_id=cr))
        self.assertEqual(self.create(tenant=OTHER).error, "ad_account_not_in_client")


class TestCreativeFile(DraftBase):
    def write(self, name: str, content: bytes) -> str:
        path = os.path.join(self.root, name)
        with open(path, "wb") as handle:
            handle.write(content)
        return path

    def test_valid_files(self) -> None:
        self.assertEqual(dc.read_creative_file("ok.png", self.env).format, "png")
        self.write("a.jpg", JPEG)
        found = dc.read_creative_file("a.jpg", self.env)
        self.assertEqual((found.format, len(found.sha256)), ("jpeg", 64))

    def test_refusals(self) -> None:
        self.write("doc.gif", b"GIF89a" + b"\x00" * 10)
        self.write("big.png", b"\x89PNG\r\n\x1a\n" + b"\x00" * 5000)
        outside = tempfile.mkdtemp(prefix="d11-out-")
        self.addCleanup(shutil.rmtree, outside, True)
        with open(os.path.join(outside, "x.png"), "wb") as handle:
            handle.write(b"\x89PNG\r\n\x1a\n")
        os.symlink(os.path.join(outside, "x.png"), os.path.join(self.root, "link.png"))
        os.mkdir(os.path.join(self.root, "dir.png"))
        cases = {
            "doc.gif": "creative_format_unsupported",
            "big.png": "creative_too_large",
            "../x.png": "creative_path_invalid",
            "sub/../../x.png": "creative_path_invalid",
            os.path.join(outside, "x.png"): "creative_path_outside_root",
            "link.png": "creative_path_outside_root",
            "dir.png": "creative_not_regular_file",
            "https://cdn.example.vn/a.png": "creative_remote_url_unsupported",
            "file:///etc/passwd": "creative_path_invalid",
            "": "creative_asset_missing",
            "missing.png": "creative_file_missing",
        }
        for path, code in cases.items():
            with self.subTest(path=path):
                with self.assertRaises(dc.DraftError) as caught:
                    dc.read_creative_file(path, self.env)
                self.assertEqual(caught.exception.code, code)
        env = {k: v for k, v in self.env.items() if k != dc.ROOT_ENV}
        with self.assertRaises(dc.DraftError) as caught:
            dc.read_creative_file("ok.png", env)
        self.assertEqual(caught.exception.code, "creative_upload_root_missing")


class TestCreativeUpload(DraftFlow):
    def test_upload_returns_hash_and_replays(self) -> None:
        from ptt_meta.creative_upload import upload_creative_link

        kw = dict(client_id=CLIENT, creative_submission_id=CREATIVE, external_account_id=ACT, tenant_id=TENANT,
                  repo=self.repo, gate=self.gate, draft_data=self.data, actor="m1", environ=self.env)
        first = upload_creative_link(**kw)
        self.assertTrue(first["ok"], first)
        self.assertTrue(first["image_hash"].startswith("fakehash_"))
        too_soon = upload_creative_link(**kw)
        self.assertEqual(too_soon["error"], "E_EDIT_TOO_SOON")
        self.clock.advance(seconds=31)
        again = upload_creative_link(**kw)
        self.assertEqual((again["image_hash"], again["replayed"]), (first["image_hash"], True))
        self.assertEqual(len(self.fake.created("creative")), 1)
        no_gate = upload_creative_link(**{**kw, "gate": None})
        self.assertEqual(no_gate["error"], "write_transport_not_allowed")
        other = upload_creative_link(**{**kw, "tenant_id": OTHER})
        self.assertEqual(other["error"], "creative_not_found")
        self.assert_no_token()

    def test_validate_upload_never_calls_meta(self) -> None:
        out = dc.validate_creative_upload(self.repo, self.data, tenant_id=TENANT, client_id=CLIENT,
                                          creative_submission_id=CREATIVE, environ=self.env)
        self.assertEqual(out["format"], "png")
        self.assertEqual(self.fake.calls, [])


class TestRegistry(DraftBase):
    def test_link_idempotent_conflict_and_tenant_isolation(self) -> None:
        second = "d1100000-0000-4000-8000-0000000000c2"
        self.data.creatives[(TENANT, CLIENT, second)] = {"id": second, "client_id": CLIENT, "status": "approved",
                                                        "asset_url": "ok.png"}
        kw = dict(client_id=CLIENT, creative_id=CREATIVE, ad_id="ad_1", adset_id="as_1", campaign_id="c_1",
                  creative_ext_id="cr_1", actor="t", note="n")
        with self.repo.unit(TENANT) as unit:
            first = self.data.link(unit, **kw)
            again = self.data.link(unit, **kw)
            self.assertEqual((first["created"], again["created"], again["id"]), (True, False, first["id"]))
            with self.assertRaises(dc.DraftError) as caught:
                self.data.link(unit, **{**kw, "creative_id": second})
            self.assertEqual(caught.exception.code, "creative_link_conflict")
        with self.repo.unit(OTHER) as unit:
            self.assertEqual(self.data.links(unit, CLIENT), [])
            with self.assertRaises(dc.DraftError):
                self.data.link(unit, **kw)
        self.assertEqual(len(self.data.link_rows), 1)


class TestDraftApi(DraftFlow):
    """Part C1: the four D11 routes of cr_api (flag first, strict body, roles, scope, audit with request id)."""

    def setUp(self) -> None:
        super().setUp()
        self.deps = Deps(repo=self.repo, environ=self.env, write_gate=self.gate, facts=lambda row: fresh(),
                         clock=self.clock, draft_data=self.data)

    def api(self, method: str, path: str, body: Any = None, *, actor: str = "m1", scope: Any = "*",
            tenant: str = TENANT, deps: Deps | None = None, rid: str = "req-d11-api") -> tuple[int, dict[str, Any]]:
        who = Identity(tenant=tenant, actor=actor, kind="staff", request_id=rid, client_scope=scope)
        raw = b"" if body is None else json.dumps(body).encode()
        return dispatch(deps or self.deps, who, method, path, {}, raw)

    def test_flag_off_404_without_database(self) -> None:
        from tests.test_meta_agent_gd3_d13_api import NoDatabase

        env = {k: v for k, v in self.env.items() if k != DRAFT}
        deps = Deps(repo=NoDatabase(), environ=env)
        for method, path in (("POST", "/draft-campaigns"), ("POST", "/draft-campaigns/preflight"),
                             ("GET", f"/draft-campaigns/{uuid.uuid4()}"), ("POST", "/creatives/upload")):
            with self.subTest(path=path):
                self.assertEqual(self.api(method, path, {}, deps=deps),
                                 (404, {"error": "gd3_draft_campaigns_disabled"}))

    def test_identity_fields_in_the_body_are_refused(self) -> None:
        for field_name in ("actor", "tenant_id", "role", "caps"):
            with self.subTest(field=field_name):
                status, body = self.api("POST", "/draft-campaigns", {**spec(), field_name: "x"})
                self.assertEqual((status, body["error"], body["fields"]), (400, "unknown_fields", [field_name]))
        self.assertEqual(self.store.rows, {})

    def test_roles_and_scope(self) -> None:
        self.assertEqual(self.api("POST", "/draft-campaigns", spec(), actor="nobody")[0], 403)
        self.assertEqual(self.api("POST", "/draft-campaigns", spec(), scope=frozenset({OTHER_CLIENT}))[1]["error"],
                         "client_scope_denied")
        # D12 A1: the account manager is refused at the route (it has no decide cap), before any CR or pre-flight.
        for path in ("/draft-campaigns", "/draft-campaigns/preflight"):
            self.assertEqual(self.api("POST", path, spec(), actor="x1"), (403, {"error": "role_forbidden"}))
        self.assertEqual((self.store.rows, self.data.checks), ({}, []))

    def test_create_audit_detail_and_isolation(self) -> None:
        self.sink.events.clear()
        status, body = self.api("POST", "/draft-campaigns", spec(), rid="req-d11-create")
        self.assertEqual(status, 200, body)
        cr = body["cr_id"]
        self.assertIn("gd3_api.draft.create", self.audit_actions())
        self.assertEqual({e.request_id for e in self.sink.events if e.action.startswith("gd3_api.")}, {"req-d11-create"})
        status, detail = self.api("GET", f"/draft-campaigns/{cr}", actor="x1")
        self.assertEqual((status, detail["draft"]["draft"]["campaign"]["status"]), (200, "PAUSED"))
        self.assertEqual(self.api("GET", f"/draft-campaigns/{cr}", scope=frozenset({OTHER_CLIENT}))[1]["error"],
                         "client_scope_denied")
        self.store.role_assignments.append((OTHER, "p9", "approver"))
        self.assertEqual(self.api("GET", f"/draft-campaigns/{cr}", actor="p9", tenant=OTHER)[0], 404)
        self.assertEqual(self.fake.calls, [])

    def test_non_paused_refused_with_audit(self) -> None:
        self.sink.events.clear()
        status, body = self.api("POST", "/draft-campaigns", spec(status="ACTIVE"), rid="req-d11-active")
        self.assertEqual((status, body["error"], body["fields"]), (400, "draft_status_not_paused", ["$.status"]))
        event = [e for e in self.sink.events if e.action == "gd3_api.draft.refused"][0]
        self.assertEqual((event.request_id, event.tenant_id, event.actor), ("req-d11-active", TENANT, "m1"))
        self.assertEqual(self.store.rows, {})

    def test_preflight_route_and_block(self) -> None:
        status, body = self.api("POST", "/draft-campaigns/preflight", spec(idempotency_key=None))
        self.assertEqual((status, body["preflight"]["verdict"]), (200, "PASS"), body)
        status, body = self.api("POST", "/draft-campaigns", spec(primary_text="Thuốc chữa khỏi"))
        self.assertEqual((status, body["error"]), (409, "E_PREFLIGHT_BLOCK"))
        self.assertIn("FR-10.10", body["rule_ids"])
        self.assertEqual(self.store.rows, {})

    def test_creative_upload_check_never_calls_meta(self) -> None:
        status, body = self.api("POST", "/creatives/upload", {"client_id": CLIENT, "creative_submission_id": CREATIVE})
        self.assertEqual((status, body["format"], len(body["sha256"])), (200, "png", 64), body)
        self.data.creatives[(TENANT, CLIENT, CREATIVE)]["asset_url"] = "https://cdn.example.vn/a.png"
        status, body = self.api("POST", "/creatives/upload", {"client_id": CLIENT, "creative_submission_id": CREATIVE})
        self.assertEqual((status, body["error"]), (400, "creative_remote_url_unsupported"))
        self.assertEqual(self.fake.calls, [])


if __name__ == "__main__":
    unittest.main()
