"""GĐ3 D12 on Postgres: ledger rows in meta_policies, the AC-27 experiment lock, audiences (consent, R3, hashed list,
fake create) and the creative bandit reading meta_entities / daily_performance, as the D10 application role
(LOGIN NOSUPERUSER NOBYPASSRLS).

Runs only when PTT_META_GD3_D12_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, prepared like D11. Meta is a fake transport only; every customer value is fake and marked FAKE;
no key, no token, no network, no model.
"""
from __future__ import annotations

import hashlib
import json
import os
import unittest
import uuid
from datetime import timedelta
from typing import Any
from unittest import mock as umock

import tests.test_meta_agent_gd3_d10_db as d10
import tests.test_meta_agent_gd3_d11_db as d11
from ptt_meta import audiences as au
from ptt_meta import creative_bandit as cb
from ptt_meta import experiments as ex
from ptt_meta.change_requests import ChangeItem, create_change_request
from ptt_meta.cr_server_inputs import run_policy_check_server
from ptt_meta.gd3_ledger import AUDIENCE_KEY, BANDIT_KEY, EXPERIMENT_KEY, KEYS, append, records
from tests.test_meta_agent_gd3_d8_db import fresh

ROOT = d10.ROOT
TENANT_A, TENANT_B, CLIENT_A = d10.TENANT_A, d10.TENANT_B, d10.CLIENT_A
D12_ENV = {"PTT_META_AGENT_EXPERIMENTS_ENABLED": "1", "PTT_META_AGENT_AUDIENCES_ENABLED": "1",
           "PTT_META_AGENT_BANDIT_ENABLED": "1"}
D12_RO = ("meta_entities",)
PARAMS = {"incrementality.alpha": 0.05, "incrementality.power": 0.8, "incrementality.mde_relative": 0.2,
          "incrementality.min_test_days": 14, "incrementality.max_test_days": 28}
BANDIT_PARAMS = {"creative_bandit.algorithm": "thompson_sampling", "creative_bandit.max_new_ads_per_batch": 1,
                 "creative_bandit.max_explore_share": 0.5, "creative_bandit.min_impressions_per_arm": 5000,
                 "PB-03.frequency_7d": 3.0, "change_batching.window_days": 7,
                 "learning.cooldown_days_after_significant_edit": 7}
LABELS = {"hook": "h1", "cta": "c1", "format": "image", "offer_presentation": "o1"}
CANARY_EMAIL = "FAKE.canary.d12db@example.invalid"
CANARY_PHONE = "0900001212"
CANARY_NAME = "FAKECANARYDB"
FAKE_LIST = [{"email": CANARY_EMAIL, "phone": CANARY_PHONE, "first_name": CANARY_NAME},
             {"email": "FAKE.second.d12db@example.invalid"}]


class TestNoD12Migration(unittest.TestCase):
    def test_no_gd3_d12_sql_file(self) -> None:
        sql_files = [p.name for d in (ROOT / "docs" / "specs", ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in sql_files if "gd3-d12" in n or "gd3_d12" in n], [])


def _require_safe_url() -> str:
    url = os.environ.get("PTT_META_GD3_D12_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D12_TEST_DATABASE_URL is not set")
    with umock.patch.dict(os.environ, {"PTT_META_GD3_D11_TEST_DATABASE_URL": url}):
        return d11._require_safe_url()


class _D12Case(d11._DraftCase):
    """Extra grant = deploy proposal of the report: the app role reads meta_entities (learning / cooldown)."""

    @classmethod
    def setUpClass(cls) -> None:
        url = _require_safe_url()
        with umock.patch.dict(os.environ, {"PTT_META_GD3_D11_TEST_DATABASE_URL": url}):
            super().setUpClass()
        with cls.admin.cursor() as cur:
            cur.execute(f"GRANT SELECT ON {', '.join(D12_RO)} TO {d10.APP_ROLE}")

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            cur.execute(f"REVOKE ALL ON {', '.join(D12_RO)} FROM {d10.APP_ROLE}")
        super().tearDownClass()

    def setUp(self) -> None:
        super().setUp()
        self.env.update(D12_ENV)

    def d12_rows(self, tenant: str = TENANT_A) -> list[tuple[str, str]]:
        with self.admin.cursor() as cur:
            cur.execute("SELECT id::text, document::text FROM meta_policies WHERE tenant_id = %s AND active = FALSE "
                        "AND (document ? 'meta_gd3_experiment' OR document ? 'meta_gd3_audience' "
                        "OR document ? 'meta_gd3_bandit') ORDER BY id", (tenant,))
            return cur.fetchall()

    def checks(self, cr: str) -> list[dict[str, Any]]:
        raw = self.one("SELECT checks FROM meta_policy_evaluations WHERE cr_id = %s ORDER BY evaluated_at DESC LIMIT 1",
                       cr)[0]
        return json.loads(raw) if isinstance(raw, str) else raw

    def budget_cr(self, name: str, oid: str, **kw: Any) -> str:
        return create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("m1"), source="human",
            idempotency_key=self.key(f"cr-{name}"), items=[ChangeItem("adset", oid, 100, 95)],
            action="decrease_budget", ad_account_id=self.acct, currency="VND", account_timezone=d10.HCM,
            environ=self.env, **kw).change_request.id

    def policy(self, cr: str) -> str:
        run_policy_check_server(self.repo(), tenant_id=TENANT_A, cr_id=cr, fresh_facts=fresh(), stores=self.dstores(),
                                environ=self.env, now=self.clock())
        return self.status(cr)


class TestLedgerOnPostgres(_D12Case):
    def test_rows_are_inactive_append_only_and_tenant_scoped(self) -> None:
        from ptt_meta.autonomy_promotion import ledger_records

        obj = self.key("ledger-obj")
        with self.repo().unit(TENANT_A) as unit:
            active_before = [d.id for d in unit.active_policies()]
            # "designed" first: the experiment fold refuses an object without it (and the lock then fails closed).
            for key in KEYS:
                append(unit, key, object_id=obj, kind="designed", actor_id="a1", at=self.clock(), client_id=CLIENT_A,
                       scope="account", scope_id=self.acct, data={"n": 1, "ad_account_id": self.acct})
        first = self.d12_rows()
        with self.repo().unit(TENANT_A) as unit:
            append(unit, EXPERIMENT_KEY, object_id=obj, kind="cancelled", actor_id="a1", at=self.clock(),
                   client_id=CLIENT_A, scope="account", scope_id=self.acct, data={"reason": "FAKE"})
            self.assertEqual([r["seq"] for r in records(unit, EXPERIMENT_KEY, object_id=obj)], [1, 2])
            self.assertEqual([d.id for d in unit.active_policies()], active_before)
            self.assertEqual(ledger_records(unit, CLIENT_A, self.acct), [])
        after = self.d12_rows()
        self.assertEqual(set(first) - set(after), set(), "earlier rows are never changed or removed")
        self.assertEqual(len(after), len(first) + 1)
        self.assertEqual(self.one("SELECT COUNT(*) FROM meta_policies WHERE active = TRUE AND document ? "
                                  "'meta_gd3_experiment'")[0], 0)
        with self.repo().unit(TENANT_B) as unit:
            self.assertEqual([records(unit, key, object_id=obj) for key in KEYS], [[], [], []])
        self.exec("INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active) VALUES "
                  "(%s, %s, 'account', %s, 0, %s::jsonb, FALSE)", str(uuid.uuid4()), TENANT_A, self.acct,
                  json.dumps({"meta_autonomy": {"kind": "fact", "client_id": CLIENT_A, "seq": 1}}))
        with self.repo().unit(TENANT_A) as unit:
            self.assertEqual(len(records(unit, AUDIENCE_KEY, object_id=obj)), 1)
            self.assertEqual(len(records(unit, BANDIT_KEY, object_id=obj)), 1)


class TestExperimentLockOnPostgres(_D12Case):
    def test_running_test_blocks_create_and_stop_unblocks(self) -> None:
        a, b = self.oid("exp-a"), self.oid("exp-b")
        spec = {"client_id": CLIENT_A, "ad_account_id": self.acct, "campaign_id": self.oid("exp-c"),
                "hypothesis": "FAKE hypothesis", "variable": "creative", "primary_metric": "ctr", "baseline_rate": 0.05,
                "expected_daily_traffic_per_arm": 1000, "arms": [{"name": "A", "adset_id": a},
                                                                 {"name": "B", "adset_id": b}]}
        with self.repo().unit(TENANT_A) as unit:
            exp = ex.design_experiment(unit, spec=spec, actor=self.user("m1"), params=PARAMS, now=self.clock(),
                                       environ=self.env)
        with self.repo().unit(TENANT_A) as unit:
            ex.start_experiment(unit, exp["id"], actor=self.user("p1"), now=self.clock(), environ=self.env)
        cr = self.budget_cr("lock-1", a)
        self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
        lock = [c for c in self.checks(cr) if c.get("rule_id") == "EXPERIMENT_LOCK"]
        self.assertEqual((lock[0]["result"], lock[0]["reason_code"]), ("FAIL", "E_EXPERIMENT_ACTIVE"))
        with self.repo().unit(TENANT_B) as unit:
            self.assertIsNone(ex.get_experiment(unit, exp["id"]))
        with self.repo().unit(TENANT_A) as unit:
            ex.stop_experiment(unit, exp["id"], actor=self.user("p1"), reason="FAKE stop", now=self.clock(),
                               environ=self.env)
        free = self.budget_cr("lock-2", a)
        self.policy(free)
        self.assertFalse([c for c in self.checks(free) if c.get("rule_id") == "EXPERIMENT_LOCK"])

    def test_unreadable_ledger_fails_closed_and_the_transaction_survives(self) -> None:
        bad = str(uuid.uuid4())
        self.exec("INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, active) VALUES "
                  "(%s, %s, 'account', %s, 0, %s::jsonb, FALSE)", bad, TENANT_A, self.acct,
                  json.dumps({"meta_gd3_experiment": "not-an-object"}))
        try:
            cr = self.budget_cr("unreadable", self.oid("unrelated"))
            self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
            lock = [c for c in self.checks(cr) if c.get("rule_id") == "EXPERIMENT_LOCK"]
            self.assertEqual(lock[0]["reason_code"], "E_EXPERIMENT_ACTIVE")
        finally:
            self.exec("DELETE FROM meta_policies WHERE id = %s", bad)


class TestAudiencesOnPostgres(_D12Case):
    def setUp(self) -> None:
        from ptt_meta.meta_audience_mock import MetaAudienceMock
        from ptt_meta.write_gateway import WriteQuotaGate

        super().setUp()
        self.afake = MetaAudienceMock(kill_k0=lambda: self.env.get("PTT_META_AGENT_KILL_K0") == "1",
                                      id_prefix=f"{uuid.uuid4().hex[:6]}_")
        self.agate = WriteQuotaGate(transport=self.afake, clock=self.clock, environ=self.env,
                                    default_access_tier="limited", kill_switch_store=self.pks, breaker_store=self.pcb)
        self.source = au.MemoryListSource({"list-1": FAKE_LIST})

    def astores(self) -> dict[str, Any]:
        return {"kill_switch_store": self.pks, "breaker_store": self.pcb, "write_gate": self.agate}

    def test_crm_list_two_people_fake_create_and_no_pii_anywhere(self) -> None:
        from ptt_meta.cr_approvals import approve_change_request
        from ptt_meta.executor import execute_change_request

        with self.repo().unit(TENANT_A) as unit:
            consent = au.record_consent(unit, client_id=CLIENT_A, ad_account_id=self.acct, reference="HĐ-FAKE-DB",
                                        actor=self.user("a1"), now=self.clock(), environ=self.env,
                                        audit_sink=self.sink)["consent_id"]
        spec = {"idempotency_key": self.key("crm"), "client_id": CLIENT_A, "ad_account_id": self.acct,
                "type": "crm_list", "name": "FAKE list", "source_ref": "list-1", "consent_id": consent}
        out = au.create_audience_request(self.repo(), self.data, tenant_id=TENANT_A, actor=self.user("a1"), spec=spec,
                                         source=self.source, facts=lambda r, i: fresh(), stores=self.astores(),
                                         environ=self.env, now=self.clock(), audit_sink=self.sink)
        cr = out["cr_id"]
        self.assertEqual((out["risk_level"], out["action"], out["row_count"], self.status(cr)),
                         ("R3", "customer_list_upload", 2, "PENDING_APPROVAL"))
        self.assertEqual(self.one("SELECT change_type FROM campaign_write_requests WHERE id = %s", cr)[0],
                         "create_adset")
        for actor in ("m1", "p1"):
            approve_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, actor_id=self.user(actor), action={},
                                   context=fresh(), environ=self.env, now=self.clock(), stores=self.astores())
        self.assertEqual(self.status(cr), "SCHEDULED")
        result = execute_change_request(self.repo(), tenant_id=TENANT_A, cr_id=cr, gate=self.agate,
                                        fresh_facts=fresh(), kill_switch_store=self.pks, breaker_store=self.pcb,
                                        environ=self.env, now=self.clock(), draft_data=self.data,
                                        audience_source=self.source, audit_sink=self.sink)
        self.assertEqual(result.status, "SUCCESS", result)
        self.assertEqual(len(self.afake.calls), 1)
        with self.repo().unit(TENANT_A) as unit:
            self.assertTrue(au.get_audience(unit, out["audience_id"])["meta_audience_id"].startswith("aud_fake_"))
        with self.repo().unit(TENANT_B) as unit:
            self.assertIsNone(au.get_audience(unit, out["audience_id"]))
        self.assert_no_pii()

    def assert_no_pii(self) -> None:
        canaries = [CANARY_EMAIL, CANARY_EMAIL.lower(), CANARY_PHONE, "84900001212", CANARY_NAME, CANARY_NAME.lower(),
                    hashlib.sha256(CANARY_EMAIL.lower().encode()).hexdigest(),
                    hashlib.sha256(b"84900001212").hexdigest(), self.token]
        with self.admin.cursor() as cur:
            cur.execute("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")
            tables = [r[0] for r in cur.fetchall()]
            for table in tables:
                for canary in canaries:
                    cur.execute(f'SELECT COUNT(*) FROM public."{table}" t WHERE t::text LIKE %s', (f"%{canary}%",))
                    self.assertEqual(cur.fetchone()[0], 0, (table, canary[:6]))
        text = repr([(e.action, e.before, e.after) for e in self.sink.events]) + repr(self.afake.audiences)
        for canary in canaries:
            self.assertNotIn(canary, text)


class TestBanditOnPostgres(_D12Case):
    def entity(self, adset: str, status: str, **kw: Any) -> None:
        self.exec("INSERT INTO meta_entities (id, tenant_id, external_id, entity_type, learning_status, cooldown_until, "
                  "last_significant_edit_at) VALUES (%s, %s, %s, 'adset', %s, %s, %s)", str(uuid.uuid4()), TENANT_A,
                  adset, status, kw.get("cooldown_until"), kw.get("edited"))

    def perf(self, adset: str, ad: str, impressions: int, conversions: int, reach: int, days_ago: int) -> None:
        # The older grain index (client, channel, campaign, adset, level, date) has no ad id: one day per ad here.
        self.exec("INSERT INTO daily_performance (client_id, external_campaign_id, performance_date, impressions, "
                  "reach, conversions, insight_level, external_adset_id, external_ad_id, tenant_id) "
                  "VALUES (%s, %s, %s, %s, %s, %s, 'ad', %s, %s, %s)", CLIENT_A, self.key("bandit-c"),
                  (self.clock() - timedelta(days=days_ago)).date(), impressions, reach, conversions, adset, ad,
                  TENANT_A)

    def test_inputs_from_db_skip_learning_and_same_seed_same_result(self) -> None:
        ok, learning, missing = self.oid("b-ok"), self.oid("b-learn"), self.oid("b-missing")
        self.entity(ok, "SUCCESS")
        self.entity(learning, "LEARNING")
        self.perf(ok, f"{ok}-1", 9000, 90, 8000, 1)
        self.perf(ok, f"{ok}-2", 9000, 40, 2000, 2)
        self.perf(learning, f"{learning}-1", 9000, 10, 8000, 1)
        specs = [{"adset_id": ok, "ads": [{"ad_id": f"{ok}-1", "labels": LABELS}, {"ad_id": f"{ok}-2", "labels": LABELS}],
                  "candidates": [{"creative_submission_id": self.creative, "labels": {**LABELS, "hook": "h2"}}]},
                 {"adset_id": learning}, {"adset_id": missing}]
        with self.repo().unit(TENANT_A) as unit:
            inputs = cb.load_inputs_pg(unit.cur, TENANT_A, specs, self.clock())
        self.assertEqual([i["learning_status"] for i in inputs], ["SUCCESS", "LEARNING", None])
        self.assertEqual(inputs[0]["arms"][1]["frequency_7d"], 4.5)
        with self.repo().unit(TENANT_B) as unit:
            other = cb.load_inputs_pg(unit.cur, TENANT_B, specs, self.clock())
        self.assertEqual([(i["learning_status"], i["arms"]) for i in other], [(None, [])] * 3)
        first = cb.decide_batch(inputs, BANDIT_PARAMS, seed=2026, now=self.clock())
        second = cb.decide_batch(inputs, BANDIT_PARAMS, seed=2026, now=self.clock())
        self.assertEqual(first, second)
        expected = {ok: None, learning: "bandit_skip_learning", missing: "bandit_skip_unknown_learning"}
        self.assertEqual({d["adset_id"]: d["skipped"] for d in first["decisions"]}, expected)
        before = self.one("SELECT COUNT(*) FROM campaign_write_requests WHERE tenant_id = %s", TENANT_A)[0]
        run = cb.run_bandit(self.repo(), self.data, tenant_id=TENANT_A, actor=self.user("m1"),
                            spec={"idempotency_key": self.key("run"), "client_id": CLIENT_A,
                                  "ad_account_id": self.acct, "seed": 2026, "adsets": specs},
                            inputs=lambda unit, s, now: cb.load_inputs_pg(unit.cur, unit.tenant, s, now),
                            params=BANDIT_PARAMS, facts=lambda r, i: fresh(), stores=self.dstores(),
                            environ=self.env, now=self.clock(), audit_sink=self.sink)
        self.assertEqual([c["ad_id"] for c in run["crs"]], [f"{ok}-2"])
        cr = run["crs"][0]["cr_id"]
        row = self.one("SELECT action, source, status, diff FROM campaign_write_requests WHERE id = %s", cr)
        self.assertEqual((row[0], row[1]), ("pause_ad", "human"))
        self.assertNotIn(row[2], ("SCHEDULED", "EXECUTING", "SUCCESS"))
        self.assertEqual(self.one("SELECT COUNT(*) FROM campaign_write_requests WHERE tenant_id = %s", TENANT_A)[0],
                         before + 1)
        self.assertEqual(self.fake.calls, [])
        with self.repo().unit(TENANT_A) as unit:
            stored = cb.get_run(unit, run["run_id"])
        self.assertEqual((stored["seed"], stored["decisions"]), (2026, run["decisions"]))
        with self.repo().unit(TENANT_B) as unit:
            self.assertIsNone(cb.get_run(unit, run["run_id"]))
        again = cb.run_bandit(self.repo(), self.data, tenant_id=TENANT_A, actor=self.user("m1"),
                              spec={"idempotency_key": self.key("run-2"), "client_id": CLIENT_A,
                                    "ad_account_id": self.acct, "seed": 2026, "adsets": specs[:1]},
                              inputs=lambda unit, s, now: cb.load_inputs_pg(unit.cur, unit.tenant, s, now),
                              params=BANDIT_PARAMS, environ=self.env, now=self.clock())
        self.assertEqual(again["decisions"][0]["skipped"], "bandit_skip_batch_window")


if __name__ == "__main__":
    unittest.main()
