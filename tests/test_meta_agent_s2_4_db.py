"""S2-4 on Postgres: the migration pair (up -> up -> down -> down -> up, same state), tenant A / B isolation under
NOSUPERUSER NOBYPASSRLS roles on every table the batch touches, the rnosai_meta_app section (meta_policies narrowed to
SELECT, INSERT; restrictive tenant policy on meta_ad_account_settings / meta_entities), and the AC-27 lock catching a
new ad that has meta_entities parents but no insight row yet.

Runs only when PTT_META_GD3_S2_4_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, prepared like D12 (project migrations, D1, D2, D3, seed-old-crs). The module creates the role
rnosai_meta_app when it is missing (dropped again at the end) and applies the S2-4 up file. Every value is fake; no
key, no token, no network, no model.
"""
from __future__ import annotations

import os
import unittest
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator
from unittest import mock as umock
from urllib.parse import urlparse

import tests.test_meta_agent_gd3_d10_db as d10
import tests.test_meta_agent_gd3_d12_db as d12
from ptt_meta import experiments as ex
from ptt_meta.change_requests import ChangeItem, create_change_request
from tests.test_meta_agent_gd3_d3_db import SEED_SQL, _connect, _run

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-s2-4-schema-rls.sql"
DOWN = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-s2-4-schema-rls.down.sql"
URL_ENV = "PTT_META_GD3_S2_4_TEST_DATABASE_URL"
PILOT_ROLE = "rnosai_meta_app"
APP = "s2_4_rls_app"
TENANT_A, TENANT_B, CLIENT_A, CLIENT_B = d10.TENANT_A, d10.TENANT_B, d10.CLIENT_A, d10.CLIENT_B
CREATIVE_TABLES = ("creative_submissions", "meta_ad_creative_links")
TOUCHED = ("meta_entities", "creative_submissions", "meta_ad_creative_links", "meta_recommendations",
           "meta_ad_account_settings", "meta_policies")
_created_pilot_role = False


def _require_safe_url() -> str:
    url = os.environ.get(URL_ENV, "").strip()
    if not url:
        raise unittest.SkipTest(f"{URL_ENV} is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433 (or no explicit port)")
    return url


def setUpModule() -> None:
    global _created_pilot_role
    url = _require_safe_url()
    admin = _connect(url)
    try:
        with admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (PILOT_ROLE,))
            if cur.fetchone() is None:
                cur.execute(f"CREATE ROLE {PILOT_ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS")
                _created_pilot_role = True
            # Wider than the pilot on purpose: the up file must narrow it back to SELECT, INSERT.
            cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON meta_policies TO {PILOT_ROLE}")
        _run(admin, UP)
    finally:
        admin.close()


def tearDownModule() -> None:
    url = _require_safe_url()
    admin = _connect(url)
    try:
        with admin.cursor() as cur:
            if _created_pilot_role:
                cur.execute(f"REVOKE ALL ON {', '.join(TOUCHED)} FROM {PILOT_ROLE}")
                cur.execute("DROP POLICY IF EXISTS ptt_meta_app_tenant_meta_ad_account_settings ON meta_ad_account_settings")
                cur.execute("DROP POLICY IF EXISTS ptt_meta_app_tenant_meta_entities ON meta_entities")
                cur.execute(f"DROP ROLE {PILOT_ROLE}")
    finally:
        admin.close()


class _Admin(unittest.TestCase):
    url: str
    admin: Any

    @classmethod
    def setUpClass(cls) -> None:
        cls.url = _require_safe_url()
        cls.admin = _connect(cls.url)
        _run(cls.admin, SEED_SQL)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.admin.close()

    def one(self, sql: str, *args: Any) -> Any:
        with self.admin.cursor() as cur:
            cur.execute(sql, args)
            return cur.fetchone()

    def all(self, sql: str, *args: Any) -> list[tuple[Any, ...]]:
        with self.admin.cursor() as cur:
            cur.execute(sql, args)
            return cur.fetchall()

    def exec(self, sql: str, *args: Any) -> None:
        with self.admin.cursor() as cur:
            cur.execute(sql, args)

    @contextmanager
    def as_role(self, role: str, tenant: str | None, *, rls: str | None = None,
                client: str | None = None) -> Iterator[Any]:
        """One transaction as `role` (SET LOCAL ROLE), with the GUCs an application session would set. Rolled back."""
        conn = _connect(self.url, autocommit=False)
        try:
            with conn.cursor() as cur:
                cur.execute(f"SET LOCAL ROLE {role}")
                if tenant is not None:
                    cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
                if rls is not None:
                    cur.execute("SELECT set_config('app.meta_tenant_rls', %s, true)", (rls,))
                if client is not None:
                    cur.execute("SELECT set_config('app.client_id', %s, true)", (client,))
                yield cur
        finally:
            conn.rollback()
            conn.close()

    @staticmethod
    def refused(cur: Any, sql: str, *args: Any) -> str:
        cur.execute("SAVEPOINT s2_4_refused")
        try:
            cur.execute(sql, args)
        except Exception as exc:  # noqa: BLE001 - the error text is checked by the caller
            cur.execute("ROLLBACK TO SAVEPOINT s2_4_refused")
            return str(exc)
        raise AssertionError(f"statement was not refused: {sql}")


class TestMigrationCycle(_Admin):
    def state(self) -> dict[str, Any]:
        tables = list(TOUCHED)
        return {
            "columns": self.all(
                "SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns "
                "WHERE table_schema = 'public' AND table_name = ANY(%s) "
                "AND column_name IN ('tenant_id', 'parent_adset_id', 'parent_campaign_id') ORDER BY 1, 2", tables),
            "rls": self.all("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class "
                            "WHERE relname = ANY(%s) AND relkind = 'r' ORDER BY 1", tables),
            "policies": self.all("SELECT tablename, policyname, permissive, roles::text, qual, with_check "
                                 "FROM pg_policies WHERE tablename = ANY(%s) ORDER BY 1, 2", tables),
            "triggers": self.all("SELECT tgrelid::regclass::text, tgname FROM pg_trigger "
                                 "WHERE NOT tgisinternal AND tgrelid::regclass::text = ANY(%s) ORDER BY 1, 2", tables),
            "indexes": self.all("SELECT tablename, indexname FROM pg_indexes WHERE tablename = ANY(%s) ORDER BY 1, 2",
                                tables),
            "constraints": self.all("SELECT conrelid::regclass::text, conname FROM pg_constraint "
                                    "WHERE conrelid::regclass::text = ANY(%s) ORDER BY 1, 2", tables),
            "function": self.one("SELECT to_regprocedure('ptt_meta_tenant_from_client()') IS NOT NULL")[0],
            "version": self.one("SELECT COUNT(*) FROM schema_migrations WHERE version = 's2-4-schema-rls'")[0],
            "pilot_rights": [self.one(f"SELECT has_table_privilege(%s, 'meta_policies', '{p}')", PILOT_ROLE)[0]
                             for p in ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE")],
        }

    def seed_creatives(self) -> list[str]:
        ids = [str(uuid.uuid4()), str(uuid.uuid4())]
        for sid, client in zip(ids, (CLIENT_A, CLIENT_B)):
            self.exec("INSERT INTO creative_submissions (id, client_id, title, asset_url, status) "
                      "VALUES (%s, %s, 'FAKE cycle', 'fake.png', 'approved')", sid, client)
            self.exec("INSERT INTO meta_ad_creative_links (client_id, creative_submission_id, external_ad_id, "
                      "link_source, is_active) VALUES (%s, %s, %s, 'manual', TRUE)", client, sid, f"s24-cycle-{sid}")
        self.addCleanup(self.exec, "DELETE FROM creative_submissions WHERE id = ANY(%s::uuid[])", ids)
        self.addCleanup(self.exec, "DELETE FROM meta_ad_creative_links WHERE creative_submission_id = ANY(%s::uuid[])",
                        ids)
        return ids

    def test_up_up_down_down_up_gives_back_the_same_state(self) -> None:
        ids = self.seed_creatives()
        counts = {t: self.one(f"SELECT COUNT(*) FROM {t}")[0] for t in TOUCHED}
        applied = self.state()
        self.assertEqual(applied["version"], 1)
        self.assertEqual(applied["pilot_rights"], [True, True, False, False, False])
        try:
            _run(self.admin, UP)
            self.assertEqual(self.state(), applied, "up is idempotent")
            _run(self.admin, DOWN)
            down = self.state()
            _run(self.admin, DOWN)
            self.assertEqual(self.state(), down, "down is idempotent")
            self.assertEqual({c[0] for c in down["columns"] if c[1] == "tenant_id"},
                             {"meta_entities", "meta_recommendations", "meta_ad_account_settings", "meta_policies"})
            self.assertFalse([c for c in down["columns"] if c[1].startswith("parent_")])
            self.assertEqual({r[0]: r[1:] for r in down["rls"]}["creative_submissions"], (False, False))
            self.assertEqual({r[0]: r[1:] for r in down["rls"]}["meta_ad_creative_links"], (False, False))
            rec = [p for p in down["policies"] if p[0] == "meta_recommendations"]
            self.assertEqual(len(rec), 1)
            self.assertIn("app.meta_tenant_rls", rec[0][4])
            self.assertFalse([p for p in down["policies"] if p[1].startswith("ptt_meta_app_tenant_")])
            self.assertFalse([p for p in down["policies"] if p[0] in CREATIVE_TABLES])
            self.assertFalse(down["triggers"])
            self.assertEqual((down["function"], down["version"]), (False, 0))
            self.assertEqual(down["pilot_rights"], [True, True, False, False, False], "down widens nothing")
        finally:
            _run(self.admin, UP)
        self.assertEqual(self.state(), applied, "up again gives back the same state")
        self.assertEqual({t: self.one(f"SELECT COUNT(*) FROM {t}")[0] for t in TOUCHED}, counts, "no row lost")
        self.assertEqual(self.all("SELECT s.id::text, s.tenant_id::text FROM creative_submissions s "
                                  "WHERE s.id = ANY(%s::uuid[]) ORDER BY s.tenant_id", ids),
                         sorted([(ids[0], TENANT_A), (ids[1], TENANT_B)], key=lambda r: r[1]))
        self.assertEqual(self.one("SELECT COUNT(*) FROM meta_ad_creative_links WHERE external_ad_id LIKE 's24-cycle-%%' "
                                  "AND tenant_id IS NULL")[0], 0)


class TestTenantIsolation(_Admin):
    """APP is a fresh NOSUPERUSER NOBYPASSRLS role; rnosai_meta_app is the pilot role of the module."""

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        tag = uuid.uuid4().hex[:8]
        cls.tag = tag
        with cls.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP,))
            if cur.fetchone() is None:
                cur.execute(f"CREATE ROLE {APP} NOLOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT SELECT, INSERT, UPDATE ON creative_submissions, meta_ad_creative_links, "
                        f"meta_recommendations, meta_entities TO {APP}")
            cur.execute(f"GRANT SELECT ON clients TO {APP}")
            cls.creatives, cls.recs, cls.accounts = {}, {}, {}
            for tenant, client in ((TENANT_A, CLIENT_A), (TENANT_B, CLIENT_B)):
                sid = str(uuid.uuid4())
                cls.creatives[tenant] = sid
                cur.execute("INSERT INTO creative_submissions (id, client_id, title, asset_url, status) "
                            "VALUES (%s, %s, 'FAKE iso', 'fake.png', 'approved')", (sid, client))
                cur.execute("INSERT INTO meta_ad_creative_links (client_id, creative_submission_id, external_ad_id, "
                            "link_source, is_active) VALUES (%s, %s, %s, 'manual', TRUE)",
                            (client, sid, f"s24-{tag}-{tenant[-1]}"))
                rid = str(uuid.uuid4())
                cls.recs[tenant] = rid
                cur.execute("INSERT INTO meta_recommendations (id, tenant_id, client_id, ad_account_id, type, object_id, "
                            "action, reason, evidence, expected_impact, confidence, measurement_method, risk_level, "
                            "playbook_code, status, expires_at, idempotency_key, data_fingerprint) VALUES "
                            "(%s, %s, %s, 'act_s24', 'budget', %s, '{}', 'r', '{}', '{}', 'thấp', 'm', "
                            "'chua_cau_hinh', 'FR-6.1', 'chờ duyệt', now() + interval '1 day', %s, 'fp')",
                            (rid, tenant, client, f"s24-{tag}", f"s24-{tag}-{tenant}"))
                cur.execute("INSERT INTO meta_entities (id, tenant_id, external_id, entity_type, learning_status, "
                            "parent_adset_id, parent_campaign_id) VALUES (%s, %s, %s, 'ad', 'UNKNOWN', 'as', 'cmp')",
                            (str(uuid.uuid4()), tenant, f"s24-{tag}-ent"))
                acc = str(uuid.uuid4())
                cls.accounts[tenant] = acc
                cur.execute("INSERT INTO client_channel_accounts (id, tenant_id, client_id, channel, external_account_id, "
                            "meta, token_scopes) VALUES (%s, %s, %s, 'meta', %s, '{}'::jsonb, ARRAY['ads_read'])",
                            (acc, tenant, client, f"act-s24-{tag}-{tenant[-1]}"))
                cur.execute("INSERT INTO meta_ad_account_settings (id, tenant_id, client_channel_account_id, access_tier) "
                            "VALUES (%s, %s, %s, 'limited')", (str(uuid.uuid4()), tenant, acc))

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            cur.execute("DELETE FROM meta_ad_account_settings WHERE client_channel_account_id = ANY(%s::uuid[])",
                        (list(cls.accounts.values()),))
            cur.execute("DELETE FROM client_channel_accounts WHERE id = ANY(%s::uuid[])", (list(cls.accounts.values()),))
            cur.execute("DELETE FROM meta_entities WHERE external_id LIKE %s", (f"s24-{cls.tag}-%",))
            cur.execute("DELETE FROM meta_recommendations WHERE id = ANY(%s::uuid[])", (list(cls.recs.values()),))
            cur.execute("DELETE FROM meta_ad_creative_links WHERE creative_submission_id = ANY(%s::uuid[])",
                        (list(cls.creatives.values()),))
            cur.execute("DELETE FROM creative_submissions WHERE id = ANY(%s::uuid[])", (list(cls.creatives.values()),))
            cur.execute(f"REVOKE ALL ON creative_submissions, meta_ad_creative_links, meta_recommendations, "
                        f"meta_entities, clients FROM {APP}")
            cur.execute(f"DROP ROLE IF EXISTS {APP}")
        super().tearDownClass()

    def test_roles_are_bound_by_rls(self) -> None:
        for role in (APP, PILOT_ROLE):
            self.assertEqual(self.one("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = %s", role),
                             (False, False))

    def test_backfill_and_trigger_give_each_creative_row_its_client_tenant(self) -> None:
        rows = dict(self.all("SELECT id::text, tenant_id::text FROM creative_submissions WHERE id = ANY(%s::uuid[])",
                             list(self.creatives.values())))
        self.assertEqual(rows, {self.creatives[TENANT_A]: TENANT_A, self.creatives[TENANT_B]: TENANT_B})
        links = self.all("SELECT external_ad_id, tenant_id::text FROM meta_ad_creative_links "
                         "WHERE external_ad_id LIKE %s ORDER BY 1", f"s24-{self.tag}-%")
        self.assertEqual(links, [(f"s24-{self.tag}-a", TENANT_A), (f"s24-{self.tag}-b", TENANT_B)])
        with self.assertRaises(Exception) as caught:
            self.exec("INSERT INTO creative_submissions (id, client_id, tenant_id, title, asset_url, status) "
                      "VALUES (%s, %s, %s, 'FAKE iso bad', 'x.png', 'approved')", str(uuid.uuid4()), CLIENT_A, TENANT_B)
        self.assertIn("does not match", str(caught.exception))

    def test_creative_tables_strict_for_a_non_superuser_role(self) -> None:
        mine = list(self.creatives.values())
        for rls in (None, "on", "off"):
            with self.subTest(meta_tenant_rls=rls), self.as_role(APP, TENANT_A, rls=rls) as cur:
                cur.execute("SELECT tenant_id::text FROM creative_submissions WHERE id = ANY(%s::uuid[])", (mine,))
                self.assertEqual([r[0] for r in cur.fetchall()], [TENANT_A])
                cur.execute("SELECT tenant_id::text FROM meta_ad_creative_links WHERE external_ad_id LIKE %s",
                            (f"s24-{self.tag}-%",))
                self.assertEqual([r[0] for r in cur.fetchall()], [TENANT_A])
        with self.as_role(APP, None, rls="off") as cur:
            cur.execute("SELECT COUNT(*) FROM creative_submissions")
            self.assertEqual(cur.fetchone()[0], 0)
            cur.execute("SELECT COUNT(*) FROM meta_ad_creative_links")
            self.assertEqual(cur.fetchone()[0], 0)
        with self.as_role(APP, TENANT_A) as cur:
            new_id = str(uuid.uuid4())
            cur.execute("INSERT INTO creative_submissions (id, client_id, title, asset_url, status) "
                        "VALUES (%s, %s, 'FAKE iso new', 'n.png', 'approved') RETURNING tenant_id::text",
                        (new_id, CLIENT_A))
            self.assertEqual(cur.fetchone()[0], TENANT_A)
            cur.execute("INSERT INTO meta_ad_creative_links (client_id, creative_submission_id, external_ad_id, "
                        "link_source, is_active) VALUES (%s, %s, %s, 'manual', TRUE) RETURNING tenant_id::text",
                        (CLIENT_A, new_id, f"s24-{self.tag}-new"))
            self.assertEqual(cur.fetchone()[0], TENANT_A)
            self.refused(cur, "INSERT INTO creative_submissions (id, client_id, title, asset_url, status) "
                              "VALUES (%s, %s, 'FAKE iso b', 'b.png', 'approved')", str(uuid.uuid4()), CLIENT_B)
            self.refused(cur, "INSERT INTO creative_submissions (id, client_id, tenant_id, title, asset_url, status) "
                              "VALUES (%s, %s, %s, 'FAKE iso b', 'b.png', 'approved')",
                         str(uuid.uuid4()), CLIENT_B, TENANT_B)
            cur.execute("UPDATE creative_submissions SET title = 'FAKE iso changed' WHERE id = %s",
                        (self.creatives[TENANT_B],))
            self.assertEqual(cur.rowcount, 0)
        self.assertEqual(self.one("SELECT title FROM creative_submissions WHERE id = %s", self.creatives[TENANT_B])[0],
                         "FAKE iso")

    def test_meta_recommendations_strict_whatever_meta_tenant_rls_says(self) -> None:
        mine = list(self.recs.values())
        for rls in (None, "on", "off"):
            with self.subTest(meta_tenant_rls=rls), self.as_role(APP, TENANT_A, rls=rls) as cur:
                cur.execute("SELECT tenant_id::text FROM meta_recommendations WHERE id = ANY(%s::uuid[])", (mine,))
                self.assertEqual([r[0] for r in cur.fetchall()], [TENANT_A])
        with self.as_role(APP, None, rls="off") as cur:
            cur.execute("SELECT COUNT(*) FROM meta_recommendations")
            self.assertEqual(cur.fetchone()[0], 0)
        with self.as_role(APP, TENANT_A, client=CLIENT_B) as cur:
            cur.execute("SELECT COUNT(*) FROM meta_recommendations WHERE id = ANY(%s::uuid[])", (mine,))
            self.assertEqual(cur.fetchone()[0], 0, "app.client_id still narrows inside the tenant")
        with self.as_role(APP, TENANT_A, rls="off") as cur:
            cur.execute("UPDATE meta_recommendations SET status = 'hoãn' WHERE id = %s", (self.recs[TENANT_B],))
            self.assertEqual(cur.rowcount, 0)
            self.refused(cur, "INSERT INTO meta_recommendations (id, tenant_id, client_id, ad_account_id, type, object_id, "
                              "action, reason, evidence, expected_impact, confidence, measurement_method, risk_level, "
                              "playbook_code, status, expires_at, idempotency_key, data_fingerprint) VALUES "
                              "(%s, %s, %s, 'act_s24', 'budget', 'x', '{}', 'r', '{}', '{}', 'thấp', 'm', 'chua_cau_hinh', "
                              "'FR-6.1', 'chờ duyệt', now(), %s, 'fp')",
                         str(uuid.uuid4()), TENANT_B, CLIENT_B, f"s24-{self.tag}-cross")

    def test_pilot_role_section(self) -> None:
        rights = [self.one(f"SELECT has_table_privilege(%s, 'meta_policies', '{p}')", PILOT_ROLE)[0]
                  for p in ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE")]
        self.assertEqual(rights, [True, True, False, False, False])
        self.assertFalse(self.one("SELECT has_table_privilege(%s, 'meta_ad_account_settings', 'SELECT')",
                                  PILOT_ROLE)[0], "the migration grants nothing")
        self.exec(f"GRANT SELECT ON meta_ad_account_settings, meta_entities TO {PILOT_ROLE}")
        self.addCleanup(self.exec, f"REVOKE SELECT ON meta_ad_account_settings, meta_entities FROM {PILOT_ROLE}")
        accounts = list(self.accounts.values())
        # A session that switched app.meta_tenant_rls off (tenant_scope.apply_connection_scope with the flag off):
        # the legacy policy lets every row through, the restrictive policy of the pilot role does not.
        with self.as_role(PILOT_ROLE, TENANT_A, rls="off") as cur:
            cur.execute("SELECT tenant_id::text FROM meta_ad_account_settings WHERE client_channel_account_id = "
                        "ANY(%s::uuid[])", (accounts,))
            self.assertEqual([r[0] for r in cur.fetchall()], [TENANT_A])
            cur.execute("SELECT tenant_id::text FROM meta_entities WHERE external_id = %s", (f"s24-{self.tag}-ent",))
            self.assertEqual([r[0] for r in cur.fetchall()], [TENANT_A])
        with self.as_role(PILOT_ROLE, None, rls="off") as cur:
            cur.execute("SELECT COUNT(*) FROM meta_ad_account_settings")
            self.assertEqual(cur.fetchone()[0], 0)
            cur.execute("SELECT COUNT(*) FROM meta_entities")
            self.assertEqual(cur.fetchone()[0], 0)
        with self.as_role(APP, TENANT_A, rls="off") as cur:
            cur.execute("SELECT COUNT(DISTINCT tenant_id) FROM meta_entities WHERE external_id = %s",
                        (f"s24-{self.tag}-ent",))
            self.assertEqual(cur.fetchone()[0], 2, "another role still has only the legacy policy (unchanged)")


class TestLockFactsWithEntityParents(d12._D12Case):
    @classmethod
    def setUpClass(cls) -> None:
        url = _require_safe_url()
        with umock.patch.dict(os.environ, {"PTT_META_GD3_D12_TEST_DATABASE_URL": url}):
            super().setUpClass()

    def entity(self, external_id: str, adset: str | None, campaign: str | None, *, tenant: str = TENANT_A,
               kind: str = "ad") -> None:
        self.exec("INSERT INTO meta_entities (id, tenant_id, external_id, entity_type, learning_status, parent_adset_id, "
                  "parent_campaign_id) VALUES (%s, %s, %s, %s, 'UNKNOWN', %s, %s)",
                  str(uuid.uuid4()), tenant, external_id, kind, adset, campaign)

    def running(self, name: str) -> tuple[str, str, str]:
        a, b, camp = self.oid(f"{name}-a"), self.oid(f"{name}-b"), self.oid(f"{name}-c")
        spec = {"client_id": CLIENT_A, "ad_account_id": self.acct, "campaign_id": camp,
                "hypothesis": "FAKE hypothesis", "variable": "creative", "primary_metric": "ctr", "baseline_rate": 0.05,
                "expected_daily_traffic_per_arm": 1000, "arms": [{"name": "A", "adset_id": a},
                                                                 {"name": "B", "adset_id": b}]}
        with self.repo().unit(TENANT_A) as unit:
            exp = ex.design_experiment(unit, spec=spec, actor=self.user("m1"), params=d12.PARAMS, now=self.clock(),
                                       environ=self.env)
        with self.repo().unit(TENANT_A) as unit:
            ex.start_experiment(unit, exp["id"], actor=self.user("p1"), now=self.clock(), environ=self.env)
        self.addCleanup(self.stop, exp["id"])
        return exp["id"], a, camp

    def stop(self, exp_id: str) -> None:
        with self.repo().unit(TENANT_A) as unit:
            ex.stop_experiment(unit, exp_id, actor=self.user("p1"), reason="FAKE stop", now=self.clock(),
                               environ=self.env)

    def pause_ad(self, name: str, ad: str) -> str:
        return create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("m1"), source="human",
            idempotency_key=self.key(f"cr-{name}"), items=[ChangeItem("ad", ad, "ACTIVE", "PAUSED")],
            action="pause_ad", ad_account_id=self.acct, currency="VND", account_timezone=d10.HCM,
            environ=self.env).change_request.id

    def lock(self, cr: str) -> dict[str, Any] | None:
        found = [c for c in self.checks(cr) if c.get("rule_id") == "EXPERIMENT_LOCK"]
        return found[0] if found else None

    def step12(self, cr: str) -> dict[str, Any]:
        return [c for c in self.checks(cr) if c.get("step") == 12][0]

    def test_new_ad_with_parents_and_no_insight_is_locked(self) -> None:
        exp_id, arm, camp = self.running("s24-new")
        ad = self.oid("s24-ad-new")
        self.entity(ad, arm, camp)
        self.assertEqual(self.one("SELECT COUNT(*) FROM daily_performance WHERE external_ad_id = %s", ad)[0], 0)
        cr = self.pause_ad("s24-new", ad)
        self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
        lock = self.lock(cr)
        self.assertEqual((lock["result"], lock["reason_code"]), ("FAIL", "E_EXPERIMENT_ACTIVE"))
        self.assertEqual(lock.get("experiment_ids"), [exp_id])
        self.assertNotIn("experiment_ancestry_unresolved", self.step12(cr))

    def test_adset_entity_with_its_campaign_is_locked(self) -> None:
        _exp, _arm, camp = self.running("s24-sib")
        sibling = self.oid("s24-sibling-adset")
        self.entity(sibling, None, camp, kind="adset")
        cr = self.budget_cr("s24-sib", sibling)
        self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
        self.assertEqual(self.lock(cr)["reason_code"], "E_EXPERIMENT_ACTIVE")

    def test_parents_of_another_tenant_neither_lock_nor_resolve(self) -> None:
        _exp, arm, camp = self.running("s24-other")
        ad = self.oid("s24-ad-other")
        self.entity(ad, arm, camp, tenant=TENANT_B)
        cr = self.pause_ad("s24-other", ad)
        self.assertNotEqual(self.policy(cr), "REJECTED_BY_POLICY")
        self.assertIsNone(self.lock(cr))
        self.assertEqual(self.step12(cr).get("experiment_ancestry_unresolved"), [ad])

    def test_without_select_on_meta_entities_daily_performance_still_answers(self) -> None:
        _exp, arm, camp = self.running("s24-nogrant")
        self.exec(f"REVOKE SELECT ON meta_entities FROM {d10.APP_ROLE}")
        self.addCleanup(self.exec, f"GRANT SELECT ON meta_entities TO {d10.APP_ROLE}")
        only_entity, with_insight = self.oid("s24-ad-ent-only"), self.oid("s24-ad-insight")
        self.entity(only_entity, arm, camp)
        self.exec("INSERT INTO daily_performance (client_id, external_campaign_id, performance_date, impressions, "
                  "reach, conversions, insight_level, external_adset_id, external_ad_id, tenant_id) "
                  "VALUES (%s, %s, %s, 1, 1, 0, 'ad', %s, %s, %s)", CLIENT_A, camp, self.clock().date(), arm,
                  with_insight, TENANT_A)
        unresolved = self.pause_ad("s24-nogrant-1", only_entity)
        self.assertNotEqual(self.policy(unresolved), "REJECTED_BY_POLICY")
        self.assertEqual(self.step12(unresolved).get("experiment_ancestry_unresolved"), [only_entity])
        locked = self.pause_ad("s24-nogrant-2", with_insight)
        self.assertEqual(self.policy(locked), "REJECTED_BY_POLICY")
        self.assertEqual(self.lock(locked)["reason_code"], "E_EXPERIMENT_ACTIVE")


if __name__ == "__main__":
    unittest.main()
