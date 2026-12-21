"""S2-3 on Postgres, application role (LOGIN NOSUPERUSER NOBYPASSRLS, real RLS), fake Graph API on 127.0.0.1:

- real-write executor: token read and decrypted from client_channel_accounts (legacy RLS + tenant + client), POST body
  only, nothing of the token in the database, the logs or a URL; tenant B never gets tenant A's account or objects;
- 5 real-write CRs a day per ad account (the SQL count), the quota from the stored executions (failed and in-flight
  items count), access_tier from meta_ad_account_settings (limited without the grant, without a row or with any value
  other than full) without breaking the caller's transaction;
- build_deps in real mode (gate on GraphWriteTransport, GraphReader) and with both runtime flags (no transport);
- the worker in real mode to MONITORING, the final checkpoint without data kept MONITORING / pending;
- the daily_performance metrics provider (whole days, tenant / client / account / level filtered);
- the token_scopes_sync CLI: dry run writes nothing, --apply writes scopes and the encrypted token, prints no token.

Runs only when PTT_META_GD3_S2_3_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, prepared like D10/D13/S2-1/S2-2. No Meta, no model; the outbound network guard is on.
"""
from __future__ import annotations

import io
import json
import logging
import os
import random
import unittest
import uuid
from datetime import date, timedelta
from typing import Any
from unittest import mock as umock

import tests.test_meta_agent_gd3_d10_db as d10
import tests.test_meta_agent_gd3_d13_db as d13
import tests.test_meta_agent_s2_2_db as s22
from ptt_meta import gd3_worker, token_scopes_sync
from ptt_meta.agent_flags import GD3_REAL_WRITE, GD3_STUB_RUNTIME, GD3_WORKER
from ptt_meta.change_requests import ChangeItem, create_change_request
from ptt_meta.graph_reader import GraphReader, GraphReadError
from ptt_meta.graph_write_transport import GraphWriteTransport
from ptt_meta.real_write_pilot import E_PILOT_DAILY_LIMIT, access_tier
from ptt_meta.real_write_runtime import RealWriteQuotaGate, daily_performance_metrics, real_write_gate
from ptt_meta.write_gateway import WRITE_POINTS
from tests.meta_agent_s2_3_support import KEY_ENV, TOKEN_A, TOKEN_B, VERSION, FakeGraph, encrypted
from tests.test_meta_agent_gd3_d3_db import _snapshot
from tests.test_meta_agent_gd3_d8_db import fresh

URL_ENV = "PTT_META_GD3_S2_3_TEST_DATABASE_URL"
TENANT_A, TENANT_B, CLIENT_A, CLIENT_B = d10.TENANT_A, d10.TENANT_B, d10.CLIENT_A, d10.CLIENT_B
HCM = d10.HCM
K0 = "PTT_META_AGENT_KILL_K0"
STUB = "PTT_META_CAMPAIGN_WRITE_STUB"
ACCOUNTS = "PTT_META_CAMPAIGN_WRITE_PILOT_AD_ACCOUNTS"
PROCESS_ENV = {STUB: "0", "PTT_META_CAMPAIGN_WRITE_PILOT": "1", ACCOUNTS: "",
               "PTT_META_CAMPAIGN_WRITE_PILOT_CLIENTS": "", "PTT_META_CAMPAIGN_WRITE_PILOT_CAMPAIGNS": ""}
REAL_ENV = {**PROCESS_ENV, **KEY_ENV, GD3_REAL_WRITE: "1", "PTT_META_GRAPH_VERSION": VERSION}
ROOT = d10.ROOT


class TestNoS23Migration(unittest.TestCase):
    def test_no_s2_3_sql_file(self) -> None:
        names = [p.name.lower() for d in (ROOT / "docs" / "specs", ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in names if "s2-3" in n or "s2_3" in n or "real-write" in n], [])


class _ListHandler(logging.Handler):
    def __init__(self, out: list[str]) -> None:
        super().__init__(logging.DEBUG)
        self.out = out

    def emit(self, record: logging.LogRecord) -> None:
        self.out.append(record.getMessage())


class _S23Case(s22._S22Case):
    @classmethod
    def setUpClass(cls) -> None:
        url = os.environ.get(URL_ENV, "").strip()
        if not url:
            raise unittest.SkipTest(f"{URL_ENV} is not set")
        with umock.patch.dict(os.environ, {s22.URL_ENV: url}):
            super().setUpClass()

    def setUp(self) -> None:
        super().setUp()
        os.environ.update(PROCESS_ENV)
        for name in ("PTT_META_ACCESS_TOKEN", "META_ACCESS_TOKEN"):
            os.environ.pop(name, None)
        self.env = {**d13.API_ENV, **REAL_ENV, GD3_WORKER: "1"}
        self.graph = FakeGraph().start()
        self.addCleanup(self.graph.stop)
        self.allowed: list[str] = []
        self.logs: list[str] = []
        handler = _ListHandler(self.logs)
        root = logging.getLogger()
        previous = root.level
        root.addHandler(handler)
        root.setLevel(logging.DEBUG)
        self.addCleanup(root.removeHandler, handler)
        self.addCleanup(root.setLevel, previous)

    # --- data ---

    def real_account(self, name: str, *, tenant: str = TENANT_A, client: str = CLIENT_A, token: str = TOKEN_A,
                     scopes: tuple[str, ...] = ("ads_read", "ads_management"), allow: bool = True) -> str:
        acct = f"act_{random.randint(10**14, 10**15 - 1)}"
        if tenant == TENANT_A:
            self.exec("INSERT INTO meta_autonomy_settings (id, tenant_id, client_id, ad_account_id, level, actor_id, "
                      "created_at) VALUES (%s, %s, %s, %s, 'L1', 'seed', %s)",
                      str(uuid.uuid4()), TENANT_A, CLIENT_A, acct, d10.DAY - timedelta(days=40))
            self.trust(acct)
            self.backtest(acct, d10.DEC, d10.DAY - timedelta(days=1))
        self.exec("INSERT INTO client_channel_accounts (id, tenant_id, client_id, channel, external_account_id, status, "
                  "meta, token_scopes, access_token_encrypted, currency, timezone_name) VALUES (%s, %s, %s, 'meta', %s, "
                  "'active', '{}'::jsonb, %s, %s, 'VND', %s)",
                  str(uuid.uuid4()), tenant, client, acct, list(scopes), encrypted(token, self.env), HCM)
        if allow:
            self.allow(acct)
        return acct

    def allow(self, acct: str) -> None:
        self.allowed.append(acct)
        self.env[ACCOUNTS] = os.environ[ACCOUNTS] = ",".join(self.allowed)

    def scheduled(self, acct: str, name: str, old: Any = 100, new: Any = 95) -> tuple[str, str]:
        oid = self.oid(name)
        self.graph.objects[oid] = {"daily_budget": old}
        cr = create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("m1"), source="human",
            idempotency_key=self.key(f"cr-{name}"), items=[ChangeItem("adset", oid, old, new)],
            action="decrease_budget", account_timezone=HCM, ad_account_id=acct, currency="VND", environ=d10.CR_ONLY,
        ).change_request.id
        current = "DRAFT"
        for target in ("POLICY_CHECK", "PENDING_APPROVAL", "APPROVED", "SCHEDULED"):
            d10.transition_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, from_state=current,
                                          to_state=target, idempotency_key=f"t:{target}", environ=d10.CR_ONLY)
            current = target
        return cr, oid

    def real_gate(self, env: dict[str, str] | None = None, **kw: Any) -> RealWriteQuotaGate:
        env = env or self.env
        transport = GraphWriteTransport(self.repo(), environ=env, base_url=self.graph.url, clock=self.clock, timeout=5,
                                        **kw)
        return real_write_gate(env, kill_switch_store=self.ks, breaker_store=self.cb, repo=self.repo(),
                               clock=self.clock, persist_calls=False, transport=transport)

    def execute(self, cr: str, gate: Any = None) -> Any:
        return d10.execute_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, gate=gate or self.real_gate(),
                                          fresh_facts=fresh(), environ={**d10.ENV, **REAL_ENV, ACCOUNTS: self.env[ACCOUNTS]},
                                          now=self.clock())

    def real_worker(self, env: dict[str, str] | None = None) -> gd3_worker.WorkerRun:
        env = env or self.env
        return gd3_worker.run_once(self.repo(), environ=env, tenants=lambda: [TENANT_A],
                                   lock=lambda: gd3_worker.pg_session_lock(self.app_connect()), kill_store=self.kill,
                                   breaker_store=self.cb, clock=self.clock, gate_factory=lambda: self.real_gate(env))

    def real_deps(self) -> Any:
        return self.built({k: v for k, v in self.env.items() if k != GD3_WORKER}, runtime="0", stub="0")

    def approve_real(self, cr: str) -> str:
        for signer in ("p1", "a1"):
            if self.status(cr) != "PENDING_APPROVAL":
                break
            status, body = self.api("POST", f"/change-requests/{cr}/approve", {}, actor=signer, deps=self.real_deps())
            self.assertIn(status, (200, 403, 409), body)
        return self.status(cr)

    def assert_no_token_in_the_database(self) -> None:
        for table in ("campaign_write_requests", "change_request_items", "meta_workflow_steps", "meta_agent_audit_log",
                      "meta_policy_evaluations", "meta_change_verifications", "meta_api_calls", "notification_outbox",
                      "change_request_approvals"):
            for token in (TOKEN_A, TOKEN_B):
                found = self.one(f"SELECT COUNT(*) FROM {table} t WHERE t::text LIKE %s", f"%{token}%")[0]
                self.assertEqual(found, 0, table)
        for token in (TOKEN_A, TOKEN_B):
            self.assertNotIn(token, "\n".join(self.logs))
            for request in self.graph.requests:
                self.assertNotIn(token, request["raw_path"])


class TestRealExecutorOnPostgres(_S23Case):
    def test_write_with_the_tenant_token_from_the_database(self) -> None:
        acct = self.real_account("s23-w")
        cr, oid = self.scheduled(acct, "s23-w")
        self.assertEqual(self.execute(cr).status, "SUCCESS")
        posts = self.graph.posts()
        self.assertEqual(len(posts), 1)
        self.assertEqual(posts[0]["form"], {"daily_budget": "95", "access_token": TOKEN_A})
        self.assertEqual(posts[0]["path"], f"/{VERSION}/{oid}")
        self.assertEqual(self.graph.objects[oid]["daily_budget"], 95)
        reader = GraphReader(self.repo(), environ=self.env, base_url=self.graph.url).for_tenant(TENANT_A)
        self.assertEqual(reader.read(oid, "daily_budget"), (True, 95))
        self.assert_no_token_in_the_database()

    def test_tenant_b_gets_neither_the_account_nor_the_object_of_tenant_a(self) -> None:
        acct = self.real_account("s23-iso")
        self.real_account("s23-iso-b", tenant=TENANT_B, client=CLIENT_B, token=TOKEN_B)
        cr, oid = self.scheduled(acct, "s23-iso")
        self.assertEqual(self.execute(cr).status, "SUCCESS")
        reader = GraphReader(self.repo(), environ=self.env, base_url=self.graph.url)
        with self.assertRaises(GraphReadError) as caught:
            reader.for_tenant(TENANT_B).read(oid, "daily_budget")
        self.assertEqual(caught.exception.code, "object_account_unknown")
        loader = GraphWriteTransport(self.repo(), environ=self.env).account_loader
        self.assertIsNone(loader(TENANT_B, CLIENT_A, acct))
        self.assertIsNone(loader(TENANT_B, CLIENT_B, acct))
        self.assertEqual(loader(TENANT_A, CLIENT_A, acct)["tenant_id"], TENANT_A)
        self.assertEqual({p["form"]["access_token"] for p in self.graph.posts()}, {TOKEN_A})
        self.assert_no_token_in_the_database()

    def test_ads_read_token_and_account_outside_the_list(self) -> None:
        read_only = self.real_account("s23-ro", scopes=("ads_read",))
        cr, _ = self.scheduled(read_only, "s23-ro")
        self.assertEqual(self.execute(cr).status, "FAILED")
        self.assertIn("token_not_write_capable", json.dumps(self.one(
            "SELECT meta_response FROM campaign_write_requests WHERE id = %s", cr)[0]))
        outside = self.real_account("s23-out", allow=False)
        held, _ = self.scheduled(outside, "s23-out")
        result = self.execute(held)
        self.assertEqual((result.status, result.reason), ("ON_HOLD", "ad_account_not_in_pilot"))
        self.assertEqual(self.graph.posts(), [])

    def test_sixth_real_cr_of_the_day_is_held(self) -> None:
        acct = self.real_account("s23-day")
        for n in range(5):
            cr, _ = self.scheduled(acct, f"s23-day-{n}")
            self.assertEqual(self.execute(cr).status, "SUCCESS", n)
            self.clock.advance(minutes=1)
        sixth, _ = self.scheduled(acct, "s23-day-6")
        result = self.execute(sixth)
        self.assertEqual((result.status, result.reason), ("ON_HOLD", E_PILOT_DAILY_LIMIT))
        self.assertEqual(len(self.graph.posts()), 5)

    def test_quota_counts_stored_failed_and_sent_items(self) -> None:
        acct = self.real_account("s23-q")
        cr, _ = self.scheduled(acct, "s23-q")
        self.execute(cr)
        self.clock.advance(seconds=31)
        self.graph.script.append((400, {"error": {"code": 100, "message": "bad"}}, 0))
        bad, _ = self.scheduled(acct, "s23-q-bad")
        self.assertEqual(self.execute(bad).status, "FAILED")
        gate = self.real_gate()
        self.assertEqual(gate.precheck_slot(TENANT_A, acct, None)[2], 2 * WRITE_POINTS)
        self.assertEqual(gate.precheck_slot(TENANT_B, acct, None)[2], 0)
        self.clock.advance(seconds=301)
        self.assertEqual(gate.precheck_slot(TENANT_A, acct, None)[2], 0)

    def test_access_tier_is_limited_unless_the_settings_say_full(self) -> None:
        acct = self.real_account("s23-tier")
        with self.repo().unit(TENANT_A) as unit:
            self.assertEqual(access_tier(unit, acct), "limited")  # no SELECT grant for the application role
            unit.cur.execute("SELECT 1")
            self.assertEqual(unit.cur.fetchone()[0], 1)
        self.assertEqual(self.one("SELECT has_table_privilege(%s, 'meta_ad_account_settings', 'SELECT')",
                                  d10.APP_ROLE)[0], False)
        account_id = self.one("SELECT id FROM client_channel_accounts WHERE external_account_id = %s", acct)[0]
        self.exec(f"GRANT SELECT ON meta_ad_account_settings TO {d10.APP_ROLE}")
        self.addCleanup(self.exec, f"REVOKE ALL ON meta_ad_account_settings FROM {d10.APP_ROLE}")
        with self.repo().unit(TENANT_A) as unit:
            self.assertEqual(access_tier(unit, acct), "limited")  # no row
        for value, expected in (("full", "full"), ("standard", "limited"), (None, "limited")):
            self.exec("DELETE FROM meta_ad_account_settings WHERE client_channel_account_id = %s", account_id)
            self.exec("INSERT INTO meta_ad_account_settings (id, tenant_id, client_channel_account_id, access_tier) "
                      "VALUES (%s, %s, %s, %s)", str(uuid.uuid4()), TENANT_A, account_id, value)
            with self.repo().unit(TENANT_A) as unit:
                self.assertEqual(access_tier(unit, acct), expected, value)
            with self.repo().unit(TENANT_B) as unit:
                self.assertEqual(access_tier(unit, acct), "limited")
        self.exec("DELETE FROM meta_ad_account_settings WHERE client_channel_account_id = %s", account_id)

    def test_select_rights_used_by_s2_3(self) -> None:
        rights = {}
        for table in ("client_channel_accounts", "campaign_write_requests", "change_request_items",
                      "daily_performance", "meta_ad_account_settings", "meta_api_calls"):
            rights[table] = tuple(self.one(f"SELECT has_table_privilege(%s, '{table}', '{p}')", d10.APP_ROLE)[0]
                                  for p in ("SELECT", "INSERT", "UPDATE"))
        self.assertEqual(rights["client_channel_accounts"], (True, False, True))
        self.assertEqual(rights["daily_performance"], (True, False, False))
        self.assertEqual(rights["meta_ad_account_settings"], (False, False, False))
        self.assertEqual(rights["meta_api_calls"], (True, False, False))
        self.assertEqual(rights["campaign_write_requests"][0], True)
        self.assertEqual(self.one("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = %s", d10.APP_ROLE),
                         (False, False))
        self.assertEqual([s for s in _snapshot(self.admin) if not s.startswith("rows|")], self.schema_before)


class TestRuntimeAndWorker(_S23Case):
    def test_build_deps_real_mode_and_both_flags(self) -> None:
        self.assertIsNone(self.real_deps().write_gate)  # empty ad account list: fail closed
        self.allow("act_123456789")
        deps = self.real_deps()
        self.assertIsInstance(deps.write_gate, RealWriteQuotaGate)
        self.assertIsInstance(deps.write_gate.transport, GraphWriteTransport)
        self.assertIsInstance(deps.reader, GraphReader)
        both = self.built({**self.env, GD3_STUB_RUNTIME: "1"}, runtime="1", stub="0")
        self.assertIsNone(both.write_gate)
        self.assertIsNone(both.reader)
        off = self.built({k: v for k, v in self.env.items() if k != GD3_REAL_WRITE}, runtime="0", stub="0")
        self.assertIsNone(off.write_gate)

    def test_worker_to_monitoring_then_kept_without_data(self) -> None:
        acct = self.real_account("s23-wk")
        cr = self.rec_draft(acct, "s23-wk")
        self.graph.objects[self.oid("s23-wk")] = {"daily_budget": 100}
        self.assertEqual(self.real_worker().errors, [])
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")
        self.assertEqual(self.approve_real(cr), "SCHEDULED")
        run = self.real_worker()
        self.assertEqual(run.errors, [])
        self.assertEqual(self.status(cr), "MONITORING", run.steps)
        self.assertEqual(len(self.graph.posts()), 1)
        for _ in range(12):
            self.clock.advance(hours=24)
            self.assertEqual(self.real_worker().errors, [])
        status, vs, note = self.one("SELECT status, verification_status, meta_response -> 'verification' -> "
                                    "'verified_note' FROM campaign_write_requests WHERE id = %s", cr)
        self.assertEqual((status, vs), ("MONITORING", "pending"))
        self.assertEqual(note["why"], "real_write_insufficient_data_or_drift")
        self.assertEqual(len(self.graph.posts()), 1)
        self.assert_no_token_in_the_database()

    def test_k0_and_flags_off(self) -> None:
        acct = self.real_account("s23-k0")
        cr = self.rec_draft(acct, "s23-k0")
        self.real_worker()
        self.approve_real(cr)
        before = self.counts()
        self.assertEqual(self.real_worker({**self.env, K0: "1"}).outcome, "k0")
        self.assertEqual(self.real_worker({k: v for k, v in self.env.items() if k != GD3_REAL_WRITE}).outcome,
                         "disabled")
        self.assertEqual(self.counts(), before)
        self.assertEqual((self.status(cr), self.graph.requests), ("SCHEDULED", []))


class TestDailyPerformanceMetrics(_S23Case):
    def perf(self, tenant: str, client: str, acct: str, campaign: str, adset: str, day: date, spend: float,
             conversions: int, level: str = "adset") -> None:
        self.exec("INSERT INTO daily_performance (tenant_id, client_id, external_account_id, external_campaign_id, "
                  "external_adset_id, insight_level, performance_date, spend, impressions, clicks, conversions, "
                  "leads_crm) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, 1000, 50, %s, 0)",
                  tenant, client, acct, campaign, adset if level != "campaign" else "", level, day, spend, conversions)

    def test_before_and_after_whole_days(self) -> None:
        acct, campaign, adset = self.key("act-perf"), self.key("camp-perf"), self.key("adset-perf")
        for d, spend, conv in ((date(2025, 12, 30), 100, 10), (date(2025, 12, 31), 100, 10),
                               (date(2026, 1, 2), 120, 8), (date(2026, 1, 3), 120, 8)):
            self.perf(TENANT_A, CLIENT_A, acct, campaign, adset, d, spend, conv)
            self.perf(TENANT_A, CLIENT_A, acct, campaign, adset, d, spend * 3, conv * 3, level="campaign")
        row = {"tenant_id": TENANT_A, "client_id": CLIENT_A, "external_account_id": acct, "object_level": "adset",
               "external_object_id": adset, "external_campaign_id": campaign, "account_timezone": HCM,
               "executed_at": d10.DAY}
        provider = daily_performance_metrics(self.repo())
        data = provider(row, 72)
        self.assertEqual((data["before"]["spend"], data["after"]["spend"]), (200.0, 240.0))
        self.assertEqual((data["before"]["cpa"], data["after"]["cpa"]), (10.0, 15.0))
        self.assertEqual((data["before"]["campaign_results"], data["after"]["campaign_results"]), (60, 48))
        self.assertIsNone(provider(dict(row, tenant_id=TENANT_B), 72))
        self.assertIsNone(provider(dict(row, client_id=CLIENT_B), 72))
        self.assertIsNone(provider(dict(row, external_account_id="act_0"), 72))
        self.assertIsNone(provider(row, 96))  # Jan 4 is missing
        self.assertIsNone(provider(dict(row, account_timezone=None), 72))
        self.assertIsNone(provider(dict(row, object_level="account"), 72))


class TestTokenScopesCli(_S23Case):
    def cli(self, *argv: str, stdin: str = "", transport: Any = None) -> tuple[int, str]:
        out = io.StringIO()
        code = token_scopes_sync.main(list(argv), connect=self.app_connect(), stdin=io.StringIO(stdin), stdout=out,
                                      environ=self.env, transport=transport)
        return code, out.getvalue()

    def row(self, tenant: str, acct: str) -> tuple[Any, Any]:
        return tuple(self.one("SELECT token_scopes, access_token_encrypted FROM client_channel_accounts "
                              "WHERE tenant_id = %s AND external_account_id = %s", tenant, acct))

    def test_dry_run_then_apply_without_printing_the_token(self) -> None:
        acct = self.real_account("s23-cli", scopes=("ads_read",))
        self.real_account("s23-cli-b", tenant=TENANT_B, client=CLIENT_B, token=TOKEN_B, scopes=("ads_read",))
        before = self.row(TENANT_A, acct)
        args = ["--tenant-id", TENANT_A, "--client-id", CLIENT_A, "--external-account-id", acct]
        code, out = self.cli(*args, "--scopes", "ads_read,ads_management")
        self.assertEqual(code, 0, out)
        self.assertIn("scope_class=write_capable", out)
        self.assertIn("mode=dry-run", out)
        self.assertEqual(self.row(TENANT_A, acct), before)
        new_token = "FAKE-S23-NEW-TOKEN-0003"
        code, out = self.cli(*args, "--scopes", "ads_management,ads_read", "--new-token", "--apply",
                             stdin=new_token + "\n")
        self.assertEqual(code, 0, out)
        self.assertIn("rows=1", out)
        self.assertIn("key_id=s23k1", out)
        scopes, blob = self.row(TENANT_A, acct)
        self.assertEqual(sorted(scopes), ["ads_management", "ads_read"])
        self.assertNotEqual(bytes(blob), bytes(before[1]))
        self.assertNotIn(new_token.encode(), bytes(blob))
        from ptt_meta.token_crypto import decrypt_token_versioned

        self.assertEqual(decrypt_token_versioned(bytes(blob), environ=self.env).token, new_token)
        self.assertEqual(self.row(TENANT_B, self.allowed[-1])[0], ["ads_read"])
        for text in (out, "\n".join(self.logs)):
            for token in (new_token, TOKEN_A, TOKEN_B):
                self.assertNotIn(token, text)
        self.assertEqual(self.one("SELECT COUNT(*) FROM meta_agent_audit_log t WHERE t::text LIKE %s",
                                  f"%{new_token}%")[0], 0)

    def test_from_debug_token_uses_the_stored_token_through_a_fake_transport(self) -> None:
        acct = self.real_account("s23-dbg", scopes=())
        seen: list[tuple[str, dict[str, str]]] = []

        def fake(url: str, headers: Any) -> tuple[int, Any]:
            seen.append((url, dict(headers)))
            return 200, {"data": {"is_valid": True, "scopes": ["ads_read", "ads_management", "public_profile"]}}

        args = ["--tenant-id", TENANT_A, "--client-id", CLIENT_A, "--external-account-id", acct]
        code, out = self.cli(*args, "--from-debug-token", "--apply", transport=fake)
        self.assertEqual(code, 0, out)
        self.assertEqual(sorted(self.row(TENANT_A, acct)[0]), ["ads_management", "ads_read", "public_profile"])
        self.assertEqual(len(seen), 1)
        self.assertTrue(seen[0][0].startswith(f"https://graph.facebook.com/{VERSION}/debug_token?"))
        self.assertNotIn(TOKEN_A, out)

    def test_refusals(self) -> None:
        acct = self.real_account("s23-cli-x", scopes=("ads_read",))
        base = ["--tenant-id", TENANT_A, "--client-id", CLIENT_A, "--external-account-id", acct]
        self.assertEqual(self.cli(*base, "--scopes", "ads read;drop")[1].strip(), "error=scopes_invalid")
        self.assertEqual(self.cli("--tenant-id", TENANT_B, "--client-id", CLIENT_A, "--external-account-id", acct,
                                  "--scopes", "ads_management", "--apply")[1].strip(), "error=account_not_found")
        self.assertEqual(self.cli(*base, "--scopes", "ads_management", "--new-token", "--apply", stdin="\n")[1].strip(),
                         "error=token_empty")
        self.assertEqual(self.row(TENANT_A, acct)[0], ["ads_read"])
        with self.assertRaises(SystemExit):
            self.cli(*base, "--scopes", "ads_management", "--token", "x")


if __name__ == "__main__":
    unittest.main()
