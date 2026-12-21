"""GĐ3 D11 on Postgres: A1 server-side facts for cr_api (roles from tenant_role_assignments, newest
meta_entity_snapshots, signed client scope) read as the D10 application role (LOGIN NOSUPERUSER NOBYPASSRLS).

Runs only when PTT_META_GD3_D11_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, prepared like D13/D14. Meta is MetaWriteMock / a fake transport only; no key, no token, no
network, no model.
"""
from __future__ import annotations

import json
import os
import unittest
import uuid
from datetime import timedelta
from types import SimpleNamespace
from typing import Any
from unittest import mock as umock

import tests.test_meta_agent_gd3_d10_db as d10
import tests.test_meta_agent_gd3_d13_db as d13
from ptt_meta.change_requests import ChangeItem, create_change_request
from ptt_meta.cr_api import Deps, Identity, dispatch
from ptt_meta.cr_api_facts import DECIDE_CAP, cr_api_facts, server_facts
from ptt_meta.cr_server_inputs import run_policy_check_server
from tests.test_meta_agent_gd3_d8_db import fresh

ROOT = d10.ROOT
TENANT_A, TENANT_B, CLIENT_A = d10.TENANT_A, d10.TENANT_B, d10.CLIENT_A
API_ENV = d13.API_ENV


class TestNoD11Migration(unittest.TestCase):
    def test_no_gd3_d11_sql_file(self) -> None:
        sql_files = [p.name for d in (ROOT / "docs" / "specs", ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in sql_files if "gd3-d11" in n or "gd3_d11" in n], [])


def _require_safe_url() -> str:
    url = os.environ.get("PTT_META_GD3_D11_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D11_TEST_DATABASE_URL is not set")
    with umock.patch.dict(os.environ, {"PTT_META_GD3_D13_TEST_DATABASE_URL": url}):
        return d13._require_safe_url()


class _D11Case(d13._D13Case):
    @classmethod
    def setUpClass(cls) -> None:
        url = _require_safe_url()
        with umock.patch.dict(os.environ, {"PTT_META_GD3_D13_TEST_DATABASE_URL": url}):
            super().setUpClass()

    def server_deps(self, env: dict[str, str] = API_ENV) -> Deps:
        deps = self.deps(env)
        deps.facts = None
        deps.server_facts = cr_api_facts
        return deps

    def call(self, cr: str, actor: str, *, scope: Any = "*", tenant: str = TENANT_A, body: Any = None) -> tuple[int, dict]:
        who = Identity(tenant=tenant, actor=self.user(actor), kind="staff", request_id=f"d11-{uuid.uuid4().hex[:16]}",
                       client_scope=scope)
        raw = json.dumps(body if body is not None else {}).encode()
        return dispatch(self.server_deps(), who, "POST", f"/change-requests/{cr}/approve", {}, raw)

    def facts(self, row: dict[str, Any], actor: str, *, tenant: str = TENANT_A, scope: Any = "*") -> dict[str, Any]:
        with self.repo().unit(tenant) as unit:
            return server_facts(unit, row, actor=self.user(actor), client_scope=scope, now=self.clock())

    def snapshot(self, tenant: str, account: str, minutes_ago: float, client: str = CLIENT_A) -> None:
        self.exec("INSERT INTO meta_entity_snapshots (id, tenant_id, external_id, body, captured_at) "
                  "VALUES (%s, %s, %s, %s, %s)", str(uuid.uuid4()), tenant, self.key(f"snap-{uuid.uuid4().hex[:6]}"),
                  json.dumps({"client_id": client, "ad_account_id": account}),
                  self.clock() - timedelta(minutes=minutes_ago))


class TestServerFactsOnPostgres(_D11Case):
    def test_caps_from_tenant_roles_only(self) -> None:
        """No DECIDE role → no cap; a removed role loses the cap; tenant B never sees tenant A roles."""
        row = {"client_id": CLIENT_A, "external_account_id": self.key("act-caps")}
        for name in ("m1", "p1", "a1"):
            self.assertEqual(self.facts(row, name)["caps"], [DECIDE_CAP], name)
        self.assertEqual(self.facts(row, "x1")["caps"], [])
        self.assertEqual(self.facts(row, "nobody")["caps"], [])
        self.assertEqual(self.facts(row, "p1", tenant=TENANT_B)["caps"], [])
        self.assertEqual(self.facts(row, "b1", tenant=TENANT_A)["caps"], [])
        self.assertEqual(self.facts(row, "b1", tenant=TENANT_B)["caps"], [DECIDE_CAP])
        gone = self.user("gone")
        self.exec("INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, %s)",
                  str(uuid.uuid4()), TENANT_A, gone, "media_buyer")
        self.assertEqual(self.facts(row, "gone")["caps"], [DECIDE_CAP])
        self.exec("DELETE FROM tenant_role_assignments WHERE tenant_id = %s AND user_ref = %s", TENANT_A, gone)
        self.assertEqual(self.facts(row, "gone")["caps"], [])

    def test_data_age_from_this_tenant_newest_snapshot(self) -> None:
        account = self.key("act-age")
        row = {"client_id": CLIENT_A, "external_account_id": account}
        self.assertIsNone(self.facts(row, "p1")["data_age_minutes"])
        self.snapshot(TENANT_B, account, 1)
        self.snapshot(TENANT_A, account, -5)
        self.snapshot(TENANT_A, account, 10, client="d1000000-0000-4000-8000-0000000000ff")
        self.assertIsNone(self.facts(row, "p1")["data_age_minutes"], "other tenant / future / other client ignored")
        self.snapshot(TENANT_A, account, 90)
        self.snapshot(TENANT_A, account, 30)
        self.assertAlmostEqual(self.facts(row, "p1")["data_age_minutes"], 30.0, places=3)

    def test_scope_is_the_signed_one(self) -> None:
        row = {"client_id": CLIENT_A.upper(), "external_account_id": self.key("act-scope")}
        self.assertTrue(self.facts(row, "p1", scope="*")["in_client_scope"])
        self.assertTrue(self.facts(row, "p1", scope=frozenset({CLIENT_A}))["in_client_scope"])
        self.assertFalse(self.facts(row, "p1", scope=frozenset())["in_client_scope"])
        self.assertFalse(self.facts(row, "p1", scope=frozenset({"d1000000-0000-4000-8000-0000000000ff"}))["in_client_scope"])

    def test_cr_api_facts_ignores_the_body(self) -> None:
        row = {"client_id": CLIENT_A, "external_account_id": self.key("act-body")}
        who = Identity(tenant=TENANT_A, actor=self.user("x1"), kind="staff", request_id="d11-body-0001", client_scope=frozenset())
        call = SimpleNamespace(who=who, deps=self.server_deps(), now=self.clock(), query={},
                               body={"caps": [DECIDE_CAP], "in_client_scope": True, "data_age_minutes": 0})
        self.assertEqual(cr_api_facts(call, row), {"caps": [], "in_client_scope": False, "data_age_minutes": None})


class TestApproveWithServerFactsOnPostgres(_D11Case):
    def test_agent_cr_freshness_comes_from_the_snapshot_other_facts_stay_fail_closed(self) -> None:
        """No snapshot → E_STALE_DATA; a fresh snapshot clears it, but learning / velocity have no server source yet,
        so an agent CR is still denied (fail closed) and stays PENDING_APPROVAL."""
        acct = self.key("act-a1")
        cr = self.pending(acct, "d11-fresh")
        status, body = self.call(cr, "p1")
        self.assertEqual((status, body["error"], body["decision_code"]),
                         (409, "approval_blocked_by_policy", "DENY(E_STALE_DATA)"), body)
        self.snapshot(TENANT_A, acct, 5)
        status, body = self.call(cr, "p1")
        self.assertEqual((status, body["error"]), (409, "approval_blocked_by_policy"), body)
        self.assertNotIn("E_STALE_DATA", body["reason_codes"])
        self.assertIn("E_LEARNING", body["reason_codes"])
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")

    def test_human_r2_approves_with_server_facts(self) -> None:
        acct, oid = self.key("act-h1"), self.oid("d11-human")
        self.mock.seed(oid, acct, daily_budget=100)
        cr = create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("c1"), source="human",
            idempotency_key=self.key("d11-human"), items=[ChangeItem("adset", oid, 100, 95)],
            action="decrease_budget", account_timezone=d10.HCM, ad_account_id=acct, currency="VND", environ=d10.CR_ONLY,
        ).change_request.id
        run_policy_check_server(self.repo(), tenant_id=TENANT_A, cr_id=cr, fresh_facts=fresh(), stores=self.stores(),
                                environ=d10.ENV, now=self.clock())
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")
        self.assertEqual(self.call(cr, "x1"), (403, {"error": "role_forbidden"}))
        status, body = self.call(cr, "m1", scope=frozenset({CLIENT_A}))
        self.assertEqual(status, 200, body)
        self.assertIn(self.status(cr), {"APPROVED", "SCHEDULED", "ON_HOLD"})
        self.assertNotEqual(self.status(cr), "PENDING_APPROVAL")

    def test_denials_change_nothing(self) -> None:
        acct = self.key("act-a1")
        cr = self.pending(acct, "d11-deny")
        self.snapshot(TENANT_A, acct, 5)
        before = self.write_counts()
        self.assertEqual(self.call(cr, "x1"), (403, {"error": "role_forbidden"}))
        self.assertEqual(self.call(cr, "p1", scope=frozenset())[0], 403)
        self.assertEqual(self.call(cr, "b1", tenant=TENANT_B)[0], 404)
        self.assertEqual(self.call(cr, "p1", body={"caps": [DECIDE_CAP]})[0], 400)
        self.assertEqual(self.write_counts(), before)
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")


# --- Part B on Postgres: draft campaigns, pre-flight, executor, registry ------------------------------------------

DRAFT_RO = ("creative_submissions", "meta_client_preflight_config", "meta_client_context", "meta_preflight_dictionaries",
            "meta_object_pins")
DRAFT_INSERT = ("meta_ad_creative_links", "meta_preflight_checks")
TOKEN_REF = "PTT_D11_DB_TEST_WRITE_TOKEN"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
LANDING = "https://shop.example.vn/khuyen-mai"


class _DraftCase(_D11Case):
    """Grants below are the deploy proposal of the report (app role: read the client config / creatives, insert the
    pre-flight row and the creative link); they are revoked after the class."""

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        with cls.admin.cursor() as cur:
            cur.execute(f"GRANT SELECT ON {', '.join(DRAFT_RO)} TO {d10.APP_ROLE}")
            cur.execute(f"GRANT SELECT, INSERT ON {', '.join(DRAFT_INSERT)} TO {d10.APP_ROLE}")
            cur.execute("INSERT INTO meta_client_preflight_config (id, tenant_id, client_id, industry, allowed_domains, "
                        "allowed_locations, declared_by, approved_by, status) VALUES (%s, %s, %s, 'retail', %s::jsonb, "
                        "%s::jsonb, 'am', 'ap', 'đã duyệt')",
                        (str(uuid.uuid4()), TENANT_A, CLIENT_A, json.dumps(["example.vn"]), json.dumps(["VN", "US"])))
            cur.execute("INSERT INTO meta_client_context (id, tenant_id, client_id, sac_categories, advertiser_country, "
                        "declared_by, approved_by, status) VALUES (%s, %s, %s, '[]'::jsonb, 'VN', 'am', 'ap', 'đã duyệt')",
                        (str(uuid.uuid4()), TENANT_A, CLIENT_A))
            cur.execute("INSERT INTO meta_preflight_dictionaries (id, tenant_id, client_id, industry, term, severity) "
                        "VALUES (%s, %s, %s, 'retail', 'chữa khỏi', 'BLOCK')", (str(uuid.uuid4()), TENANT_A, CLIENT_A))

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            cur.execute(f"REVOKE ALL ON {', '.join(DRAFT_RO + DRAFT_INSERT)} FROM {d10.APP_ROLE}")
        super().tearDownClass()

    def setUp(self) -> None:
        import secrets
        import shutil
        import tempfile

        from ptt_meta.circuit_breakers import PostgresCircuitBreakerStore
        from ptt_meta.draft_campaigns import MAX_BYTES_ENV, ROOT_ENV, PgDraftData
        from ptt_meta.kill_switches import PostgresKillSwitchStore
        from ptt_meta.meta_draft_mock import MetaDraftMock
        from ptt_meta.write_gateway import WriteQuotaGate

        super().setUp()
        self.token = "FAKE-" + secrets.token_hex(16)
        self.root = tempfile.mkdtemp(prefix="d11-db-upload-")
        self.addCleanup(shutil.rmtree, self.root, True)
        with open(os.path.join(self.root, "ok.png"), "wb") as handle:
            handle.write(PNG)
        self.env = {**d10.ENV, d10.KS_FLAG: "1", d10.CB_FLAG: "1", "PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED": "1",
                    "PTT_META_AGENT_TOKEN_ROTATION_ENABLED": "1", "PTT_META_CAMPAIGN_WRITE_PILOT": "1",
                    TOKEN_REF: self.token, ROOT_ENV: self.root, MAX_BYTES_ENV: "4096"}
        patcher = umock.patch.dict(os.environ, {"PTT_META_AGENT_PREFLIGHT_ENABLED": "1"})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.pks = PostgresKillSwitchStore(self.app_connect(), clock=self.clock)
        self.pcb = PostgresCircuitBreakerStore(self.app_connect(), clock=self.clock)
        self.fake = MetaDraftMock(clock=self.clock, kill_k0=lambda: self.env.get("PTT_META_AGENT_KILL_K0") == "1",
                                  id_prefix=f"{uuid.uuid4().hex[:8]}_")
        self.dgate = WriteQuotaGate(transport=self.fake, clock=self.clock, environ=self.env,
                                    default_access_tier="limited", kill_switch_store=self.pks, breaker_store=self.pcb)
        self.data = PgDraftData(self.app_connect())
        self.acct = self.key(f"act-d-{uuid.uuid4().hex[:6]}")
        self.exec("INSERT INTO client_channel_accounts (id, tenant_id, client_id, channel, external_account_id, meta, "
                  "token_scopes, credential_ref, currency, timezone_name) VALUES (%s, %s, %s, 'meta', %s, '{}'::jsonb, "
                  "ARRAY['ads_read', 'ads_management'], %s, 'VND', %s)",
                  str(uuid.uuid4()), TENANT_A, CLIENT_A, self.acct, TOKEN_REF, d10.HCM)
        self.creative = str(uuid.uuid4())
        self.exec("INSERT INTO creative_submissions (id, client_id, title, asset_url, status) "
                  "VALUES (%s, %s, 'Banner', 'ok.png', 'approved')", self.creative, CLIENT_A)

    def dstores(self) -> dict[str, Any]:
        return {"kill_switch_store": self.pks, "breaker_store": self.pcb, "write_gate": self.dgate}

    def spec(self, name: str, **kw: Any) -> dict[str, Any]:
        base = {"idempotency_key": self.key(f"draft-{name}"), "client_id": CLIENT_A, "external_account_id": self.acct,
                "template_id": "re_traffic_warm", "campaign_name": f"D11 {name}", "adset_name": "as", "ad_name": "ad",
                "daily_budget": 200000, "creative_submission_id": self.creative, "countries": ["VN"],
                "landing_url": LANDING, "primary_text": "Giày chạy bộ", "headline": "Giảm giá", "keywords": ["giày"],
                "landing_probe": {"url": LANDING, "measured_at": self.clock().isoformat(), "elapsed_seconds": 1,
                                  "http_status": 200, "redirect_hosts": [], "body_text": "giày chạy bộ"}}
        base.update(kw)
        return base

    def create(self, given: dict[str, Any], *, tenant: str = TENANT_A, actor: str = "m1") -> Any:
        from ptt_meta.draft_campaigns import create_draft_request

        return create_draft_request(self.repo(), self.data, tenant_id=tenant, actor=self.user(actor), spec=given,
                                    request_id="d11-db-req", facts=fresh(), stores=self.dstores(), environ=self.env,
                                    now=self.clock(), audit_sink=self.sink)

    def approve(self, cr: str) -> str:
        from ptt_meta.cr_approvals import approve_change_request
        from ptt_meta.draft_campaigns import stored_preflight

        row = {"action": "create_draft", "meta_response": json.loads(json.dumps(self.meta(cr)))}
        approve_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user("p1"), action={},
                               context={**fresh(), "preflight": stored_preflight(row)}, environ=self.env,
                               now=self.clock(), stores=self.dstores())
        return self.status(cr)

    def execute(self, cr: str, **kw: Any) -> Any:
        from ptt_meta.executor import execute_change_request

        return execute_change_request(self.repo(), tenant_id=kw.pop("tenant", TENANT_A), cr_id=cr, gate=self.dgate,
                                      fresh_facts=fresh(), kill_switch_store=self.pks, breaker_store=self.pcb,
                                      environ=self.env, now=self.clock(), draft_data=self.data,
                                      audit_sink=self.sink, **kw)

    def meta(self, cr: str) -> dict[str, Any]:
        return self.one("SELECT meta_response FROM campaign_write_requests WHERE id = %s", cr)[0] or {}

    def counts(self) -> tuple[int, int, int]:
        return (self.one("SELECT COUNT(*) FROM campaign_write_requests WHERE tenant_id = %s", TENANT_A)[0],
                self.one("SELECT COUNT(*) FROM change_request_items")[0],
                self.one("SELECT COUNT(*) FROM meta_ad_creative_links WHERE client_id = %s", CLIENT_A)[0])

    def links(self, ad_id: str) -> list[tuple[Any, ...]]:
        with self.admin.cursor() as cur:
            cur.execute("SELECT creative_submission_id::text, link_source, is_active FROM meta_ad_creative_links "
                        "WHERE client_id = %s AND external_ad_id = %s", (CLIENT_A, ad_id))
            return cur.fetchall()

    def assert_no_token_in_db(self) -> None:
        for table in ("campaign_write_requests", "change_request_items", "meta_agent_audit_log", "meta_api_calls",
                      "meta_preflight_checks", "meta_ad_creative_links", "meta_policy_evaluations"):
            if self.one("SELECT to_regclass(%s)", f"public.{table}")[0] is None:
                continue
            found = self.one(f"SELECT COUNT(*) FROM {table} t WHERE t::text LIKE %s", f"%{self.token}%")[0]
            self.assertEqual(found, 0, table)
        self.assertNotIn(self.token, repr([(e.action, e.after) for e in self.sink.events]))


class TestDraftOnPostgres(_DraftCase):
    def test_full_flow_three_paused_objects_link_and_preflight_row(self) -> None:
        checks = self.one("SELECT COUNT(*) FROM meta_preflight_checks WHERE tenant_id = %s", TENANT_A)[0]
        out = self.create(self.spec("full"))
        self.assertTrue(out.ok, out)
        self.assertEqual(out.preflight["verdict"], "WARN", "industry restrictions have no DB source: WARN at best")
        self.assertEqual(self.status(out.cr_id), "PENDING_APPROVAL")
        self.assertEqual(self.one("SELECT change_type FROM campaign_write_requests WHERE id = %s", out.cr_id)[0],
                         "create_campaign")
        self.assertEqual(self.one("SELECT COUNT(*) FROM meta_preflight_checks WHERE tenant_id = %s", TENANT_A)[0],
                         checks + 1)
        self.assertEqual(self.approve(out.cr_id), "SCHEDULED")
        result = self.execute(out.cr_id)
        self.assertEqual(result.status, "SUCCESS", result)
        created = self.meta(out.cr_id)["draft"]
        self.assertEqual(created["status"], "PAUSED")
        self.assertEqual({o["status"] for o in self.fake.created() if o["level"] != "creative"}, {"PAUSED"})
        self.assertEqual(self.links(created["ad_id"]), [(self.creative, "campaign_write", True)])
        self.assertEqual(self.execute(out.cr_id).outcome, "replayed")
        self.assertEqual(len(self.fake.created()), 4)
        self.assert_no_token_in_db()

    def test_ac19_samples_block_with_zero_crs(self) -> None:
        samples = {
            "forbidden_word": self.spec("ac19-1", primary_text="Thuốc chữa khỏi bệnh"),
            "missing_sac": self.spec("ac19-2", countries=["US"]),
            "dead_url": self.spec("ac19-3", landing_probe={**self.spec("x")["landing_probe"], "http_status": 503}),
            "foreign_domain": self.spec("ac19-4", landing_url="https://evil.example.com/a",
                                        landing_probe={**self.spec("x")["landing_probe"],
                                                       "url": "https://evil.example.com/a"}),
            "out_of_geo": self.spec("ac19-5", countries=["TH"]),
        }
        for name, given in samples.items():
            with self.subTest(sample=name):
                before = self.counts()
                out = self.create(given)
                self.assertEqual((out.ok, out.error), (False, "E_PREFLIGHT_BLOCK"), out)
                self.assertTrue(out.rule_ids)
                self.assertEqual(self.counts(), before)
        self.assertEqual(self.fake.calls, [])

    def test_non_paused_refused_audited_and_nothing_written(self) -> None:
        before = self.counts()
        for name, extra in {"active": {"status": "ACTIVE"}, "case": {"STATUS": "ARCHIVED"},
                            "json": {"headline": '{"effective_status": "ACTIVE"}'}}.items():
            with self.subTest(name=name):
                out = self.create(self.spec(f"bad-{name}", **extra))
                self.assertEqual(out.error, "draft_status_not_paused")
        self.assertEqual(self.counts(), before)
        refused = [e for e in self.sink.events if e.action == "draft.refused"]
        self.assertEqual(len(refused), 3)
        self.assertEqual({e.tenant_id for e in refused}, {TENANT_A})
        self.assertEqual(self.fake.calls, [])

    def switch(self, level: str, scope: str | None) -> str:
        sid = str(uuid.uuid4())
        self.exec("INSERT INTO meta_kill_switches (id, tenant_id, level, scope_id, active, reason, actor, activated_at) "
                  "VALUES (%s, %s, %s, %s, TRUE, 'test', 'a1', NOW())", sid, TENANT_A, level, scope)
        self.addCleanup(self.exec, "UPDATE meta_kill_switches SET active = FALSE, deactivated_at = NOW() WHERE id = %s",
                        sid)
        return sid

    def test_kill_switches_k1_to_k5_and_breaker_hold_without_transport(self) -> None:
        """K1 tenant, K2 client, K3 ad account hold a draft. K4 (playbook) and K5 (object pin, agent/playbook sources
        only) do not apply to a human draft by design of D3; the report lists this as a question."""
        for level in ("K1", "K2", "K3", "K4", "K5"):
            with self.subTest(level=level):
                out = self.create(self.spec(f"ks-{level}"))
                self.assertEqual(self.approve(out.cr_id), "SCHEDULED")
                placeholder = self.one("SELECT external_object_id FROM campaign_write_requests WHERE id = %s",
                                       out.cr_id)[0]
                scope = {"K1": None, "K2": CLIENT_A, "K3": self.acct, "K4": "PB01", "K5": placeholder}[level]
                sid = self.switch(level, scope)
                calls = len(self.fake.calls)
                result = self.execute(out.cr_id)
                self.exec("UPDATE meta_kill_switches SET active = FALSE, deactivated_at = NOW() WHERE id = %s", sid)
                if level in ("K1", "K2", "K3"):
                    self.assertEqual(result.status, "ON_HOLD", (level, result))
                    self.assertEqual(len(self.fake.calls), calls)
                else:
                    self.assertEqual(result.status, "SUCCESS", (level, result))
        self.fake.calls.clear()
        out = self.create(self.spec("k0"))
        self.assertEqual(self.approve(out.cr_id), "SCHEDULED")
        self.env["PTT_META_AGENT_KILL_K0"] = "1"
        try:
            self.assertEqual(self.execute(out.cr_id).status, "ON_HOLD")
        finally:
            self.env.pop("PTT_META_AGENT_KILL_K0")
        from ptt_meta.circuit_breakers import open_breaker

        out = self.create(self.spec("cb"))
        self.assertEqual(self.approve(out.cr_id), "SCHEDULED")
        # The account is new for every test, so the open breaker does not leak into other tests.
        open_breaker(self.pcb, tenant_id=TENANT_A, code="CB-01", scope_id=self.acct, reason="test", environ=self.env,
                     now=self.clock())
        self.assertEqual(self.execute(out.cr_id).status, "ON_HOLD")
        self.assertEqual(self.fake.calls, [])

    def test_k3_engaged_midway_stops_before_the_next_call_and_leaves_paused(self) -> None:
        out = self.create(self.spec("mid"))
        self.assertEqual(self.approve(out.cr_id), "SCHEDULED")
        original = self.fake.__class__.__call__

        def engage_after_campaign(fake: Any, req: Any) -> Any:
            answer = original(fake, req)
            if req.field == "create_campaign":
                self.switch("K3", self.acct)
            return answer

        with umock.patch.object(self.fake.__class__, "__call__", engage_after_campaign):
            result = self.execute(out.cr_id)
        self.assertEqual(result.status, "PARTIAL", result)
        self.assertEqual([o["level"] for o in self.fake.created()], ["creative", "campaign"])
        self.assertEqual(self.fake.created("campaign")[0]["status"], "PAUSED")
        self.assertNotIn("adset_id", self.meta(out.cr_id)["draft"])

    def test_read_only_token_refused_and_never_stored(self) -> None:
        self.exec("UPDATE client_channel_accounts SET token_scopes = ARRAY['ads_read'] WHERE external_account_id = %s",
                  self.acct)
        out = self.create(self.spec("ro"))
        self.assertEqual(self.approve(out.cr_id), "SCHEDULED")
        result = self.execute(out.cr_id)
        self.assertEqual((result.status, result.reason), ("ON_HOLD", "token_not_write_capable"))
        self.assertEqual(self.fake.calls, [])
        self.assert_no_token_in_db()

    def test_idempotent_create_and_conflict(self) -> None:
        first = self.create(self.spec("idem"))
        again = self.create(self.spec("idem"))
        self.assertEqual((again.cr_id, again.created), (first.cr_id, False))
        other = self.create(self.spec("idem", daily_budget=300000))
        self.assertEqual(other.error, "idempotency_conflict")

    def test_registry_idempotent_conflict_and_tenant_isolation(self) -> None:
        second = str(uuid.uuid4())
        self.exec("INSERT INTO creative_submissions (id, client_id, title, asset_url, status) "
                  "VALUES (%s, %s, 'B2', 'ok.png', 'approved')", second, CLIENT_A)
        ad = self.key("ad-reg")
        kw = dict(client_id=CLIENT_A, creative_id=self.creative, ad_id=ad, adset_id="as", campaign_id="c",
                  creative_ext_id="cr", actor="t", note="n")
        repo = self.repo()
        with repo.unit(TENANT_A) as unit:
            first = self.data.link(unit, **kw)
        with repo.unit(TENANT_A) as unit:
            again = self.data.link(unit, **kw)
        self.assertEqual((first["created"], again["created"], again["id"]), (True, False, first["id"]))
        from ptt_meta.draft_campaigns import DraftError

        with self.assertRaises(DraftError) as caught:
            with repo.unit(TENANT_A) as unit:
                self.data.link(unit, **{**kw, "creative_id": second})
        self.assertEqual(caught.exception.code, "creative_link_conflict")
        with repo.unit(TENANT_B) as unit:
            self.assertEqual(self.data.links(unit, CLIENT_A), [])
        with self.assertRaises(DraftError):
            with repo.unit(TENANT_B) as unit:
                self.data.link(unit, **{**kw, "ad_id": self.key("ad-b")})
        self.assertEqual(self.links(ad), [(self.creative, "campaign_write", True)])
        self.assertEqual(self.links(self.key("ad-b")), [])

    def test_tenant_b_sees_and_changes_nothing_of_tenant_a(self) -> None:
        from ptt_meta.draft_campaigns import get_draft, validate_creative_upload
        from ptt_meta.executor import ExecutorError

        out = self.create(self.spec("iso"))
        self.assertIsNone(get_draft(self.repo(), tenant_id=TENANT_B, cr_id=out.cr_id))
        self.assertIsNotNone(get_draft(self.repo(), tenant_id=TENANT_A, cr_id=out.cr_id))
        with self.assertRaises(ExecutorError):
            self.execute(out.cr_id, tenant=TENANT_B)
        self.assertEqual(self.create(self.spec("iso-b"), tenant=TENANT_B).error, "ad_account_not_in_client")
        from ptt_meta.draft_campaigns import DraftError

        with self.assertRaises(DraftError) as caught:
            validate_creative_upload(self.repo(), self.data, tenant_id=TENANT_B, client_id=CLIENT_A,
                                     creative_submission_id=self.creative, environ=self.env)
        self.assertEqual(caught.exception.code, "creative_not_found")
        checks_b = self.one("SELECT COUNT(*) FROM meta_preflight_checks WHERE tenant_id = %s AND client_id = %s",
                            TENANT_B, CLIENT_A)[0]
        self.assertEqual(checks_b, 0)
        self.assertEqual(self.status(out.cr_id), "PENDING_APPROVAL")

    def test_flag_off_creates_nothing_and_executor_keeps_old_behaviour(self) -> None:
        from ptt_meta.draft_campaigns import DraftError

        env = {k: v for k, v in self.env.items() if k != "PTT_META_AGENT_DRAFT_CAMPAIGNS_ENABLED"}
        out = self.create(self.spec("off"))
        self.assertEqual(self.approve(out.cr_id), "SCHEDULED")
        before = self.counts()
        from ptt_meta.draft_campaigns import create_draft_request
        from ptt_meta.executor import ExecutorError, execute_change_request

        with self.assertRaises(DraftError):
            create_draft_request(self.repo(), self.data, tenant_id=TENANT_A, actor="m1", spec=self.spec("off2"),
                                 environ=env)
        with self.assertRaises(ExecutorError) as caught:
            execute_change_request(self.repo(), tenant_id=TENANT_A, cr_id=out.cr_id, gate=self.dgate,
                                   fresh_facts=fresh(), environ=env, now=self.clock())
        self.assertEqual(caught.exception.code, "write_transport_not_allowed")
        self.assertEqual(self.counts(), before)
        self.assertEqual(self.fake.calls, [])
