"""Content Agent E1 on Postgres: the GĐC1 migration pair (up -> up -> down -> down -> up, same state; brand_kits / kb_*
/ meta_client_context untouched by down), tenant A / B isolation on all 14 new tables under a NOSUPERUSER NOBYPASSRLS
role, the tenant-from-client trigger (public.clients, raises when the client is not visible), and the editor role
template (exactly two caps, nobody assigned).

Runs only when PTT_META_CONTENT_E1_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a
port other than 5432/5433, with the project migrations applied (B3 tenants + clients.tenant_id NOT NULL, B4, B15, B16).
The module seeds two fake tenants and clients, applies the up file, and removes its rows and role at the end. Every
value is fake; no key, no token, no network, no model.
"""
from __future__ import annotations

import os
import unittest
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import urlparse

from tests.test_meta_agent_gd3_d3_db import _connect, _run

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-gd1-schema.sql"
DOWN = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-gd1-schema.down.sql"
E2_UP = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-e2-planning.sql"
E2_DOWN = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-e2-planning.down.sql"
E3_DOWN = ROOT / "docs" / "specs" / "2026-12-23-meta-agent-content-e3-generation.down.sql"
_E2_WAS_APPLIED = False
URL_ENV = "PTT_META_CONTENT_E1_TEST_DATABASE_URL"
APP = "content_e1_rls_app"
TENANT_A = "e1000000-0000-4000-8000-00000000000a"
TENANT_B = "e1000000-0000-4000-8000-00000000000b"
CLIENT_A = "e1000000-0000-4000-8000-0000000000ca"
CLIENT_B = "e1000000-0000-4000-8000-0000000000cb"
TABLES = (
    "content_pillars", "content_calendar", "content_items", "content_variants", "content_assets", "asset_provenance",
    "content_compliance_checks", "content_approvals", "content_generation_costs", "content_auto_approvals",
    "content_trust_scores", "client_delegations", "business_calendars", "business_holidays",
)
CLIENT_TABLES = ("content_pillars", "content_calendar", "content_items", "content_trust_scores", "client_delegations")
REUSED = ("brand_kits", "kb_sources", "kb_claims", "meta_client_context")
EDITOR_CAPS = ["content:approve_ca1", "content:approve_ca2_editor"]
STRICT = "((tenant_id)::text = NULLIF(current_setting('app.tenant_id'::text, true), ''::text))"

# One row per table. Parents come from the same tenant unless a test says otherwise.
INSERT = {
    "content_pillars": "INSERT INTO content_pillars (id, tenant_id, client_id, name, objective) "
                       "VALUES (%(id)s, %(tenant)s, %(client)s, 'FAKE pillar ' || %(id)s, 'awareness')",
    "content_calendar": "INSERT INTO content_calendar (id, tenant_id, client_id, channel, planned_at, pillar_id) "
                        "VALUES (%(id)s, %(tenant)s, %(client)s, 'fb_page', now() + interval '3 days', %(pillar)s)",
    "content_items": "INSERT INTO content_items (id, tenant_id, client_id, calendar_id, pillar_id, format, caption) "
                     "VALUES (%(id)s, %(tenant)s, %(client)s, %(calendar)s, %(pillar)s, 'post', 'FAKE caption')",
    "content_variants": "INSERT INTO content_variants (id, tenant_id, content_item_id, variant_key, variant_variable) "
                        "VALUES (%(id)s, %(tenant)s, %(item)s, %(id)s, 'hook')",
    "content_assets": "INSERT INTO content_assets (id, tenant_id, content_item_id, variant_id, mime, storage_ref, origin) "
                      "VALUES (%(id)s, %(tenant)s, %(item)s, %(variant)s, 'image/png', 'fake://asset', 'designer')",
    "asset_provenance": "INSERT INTO asset_provenance (id, tenant_id, asset_id, adapter) "
                        "VALUES (%(id)s, %(tenant)s, %(asset)s, 'fake')",
    "content_compliance_checks": "INSERT INTO content_compliance_checks (id, tenant_id, content_item_id, "
                                 "ruleset_version, verdict) VALUES (%(id)s, %(tenant)s, %(item)s, 'v0', 'PASS')",
    "client_delegations": "INSERT INTO client_delegations (id, tenant_id, client_id, evidence_ref, signed_by_name, "
                          "signed_at, valid_from, valid_to) VALUES (%(id)s, %(tenant)s, %(client)s, 'fake://signed', "
                          "'FAKE signer', now(), now(), now() + interval '30 days')",
    "content_approvals": "INSERT INTO content_approvals (id, tenant_id, content_item_id, level, state, stage, "
                         "delegation_id) VALUES (%(id)s, %(tenant)s, %(item)s, 'CA3', 'PENDING_INTERNAL', 'delegated', "
                         "%(delegation)s)",
    "content_generation_costs": "INSERT INTO content_generation_costs (id, tenant_id, content_item_id, kind, adapter, "
                                "units, cost_estimate, currency) VALUES (%(id)s, %(tenant)s, %(item)s, 'llm', 'fake', "
                                "1, 0, 'VND')",
    "content_auto_approvals": "INSERT INTO content_auto_approvals (id, tenant_id, content_item_id, checks, "
                              "ruleset_version) VALUES (%(id)s, %(tenant)s, %(item)s, '{}'::jsonb, 'v0')",
    "content_trust_scores": "INSERT INTO content_trust_scores (id, tenant_id, client_id, pillar_id) "
                            "VALUES (%(id)s, %(tenant)s, %(client)s, %(pillar)s)",
    "business_calendars": "INSERT INTO business_calendars (id, tenant_id) VALUES (%(id)s, %(tenant)s)",
    "business_holidays": "INSERT INTO business_holidays (id, tenant_id, calendar_id, holiday_date, label) "
                         "VALUES (%(id)s, %(tenant)s, %(bcal)s, DATE '2027-01-01' + (random() * 300)::int, 'FAKE')",
}
INSERT_ORDER = ("content_pillars", "content_calendar", "content_items", "content_variants", "content_assets",
                "asset_provenance", "content_compliance_checks", "client_delegations", "content_approvals",
                "content_generation_costs", "content_auto_approvals", "content_trust_scores", "business_calendars",
                "business_holidays")
PARENT_KEYS = {"content_pillars": "pillar", "content_calendar": "calendar", "content_items": "item",
               "content_variants": "variant", "content_assets": "asset", "client_delegations": "delegation",
               "business_calendars": "bcal"}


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


def _params(tenant: str, client: str, parents: dict[str, str]) -> dict[str, Any]:
    return {"id": str(uuid.uuid4()), "tenant": tenant, "client": client, **parents}


def _insert_chain(cur: Any, tenant: str, client: str) -> dict[str, str]:
    """One row in each of the 14 tables for `tenant`, parents first. Returns table -> id."""
    ids: dict[str, str] = {}
    parents: dict[str, str] = {}
    for table in INSERT_ORDER:
        params = _params(tenant, client, parents)
        cur.execute(INSERT[table], params)
        ids[table] = params["id"]
        if table in PARENT_KEYS:
            parents[PARENT_KEYS[table]] = params["id"]
    return ids


def _parents(ids: dict[str, str]) -> dict[str, str]:
    return {key: ids[table] for table, key in PARENT_KEYS.items()}


def _delete_rows(cur: Any, tenants: tuple[str, ...]) -> None:
    for table in reversed(INSERT_ORDER):
        cur.execute("SELECT to_regclass(%s)", (f"public.{table}",))
        if cur.fetchone()[0] is not None:
            cur.execute(f"DELETE FROM {table} WHERE tenant_id = ANY(%s::uuid[])", (list(tenants),))


def setUpModule() -> None:
    global _E2_WAS_APPLIED
    url = _require_safe_url()
    admin = _connect(url)
    try:
        with admin.cursor() as cur:
            cur.execute("SELECT to_regclass('public.schema_migrations') IS NOT NULL")
            if cur.fetchone()[0]:
                cur.execute("SELECT 1 FROM schema_migrations WHERE version = 'content-e2-planning'")
                _E2_WAS_APPLIED = cur.fetchone() is not None
            else:
                _E2_WAS_APPLIED = False
        # E1 down refuses while E2 or E3 is applied. Roll those back for this suite, then put E2 back.
        with admin.cursor() as cur:
            cur.execute("SELECT to_regclass('public.schema_migrations') IS NOT NULL")
            e3_on = False
            if cur.fetchone()[0]:
                cur.execute("SELECT 1 FROM schema_migrations WHERE version = 'content-e3-generation'")
                e3_on = cur.fetchone() is not None
            if e3_on:
                cur.execute("UPDATE content_items SET brief = NULL, hashtags = NULL, cta = NULL, claim_verdict = NULL, "
                            "claim_check = NULL, claim_checked_at = NULL")
                cur.execute("UPDATE content_variants SET claim_verdict = NULL, claim_check = NULL, claim_checked_at = NULL")
                cur.execute("UPDATE content_generation_costs SET role = NULL, model = NULL, input_tokens = NULL, "
                            "output_tokens = NULL, brief_hash = NULL")
        if e3_on:
            _run(admin, E3_DOWN)
        if _E2_WAS_APPLIED:
            _run(admin, E2_DOWN)
        with admin.cursor() as cur:
            for tenant, client, code in ((TENANT_A, CLIENT_A, "E1-FAKE-A"), (TENANT_B, CLIENT_B, "E1-FAKE-B")):
                cur.execute("INSERT INTO tenants (id, name) VALUES (%s, %s) ON CONFLICT (id) DO NOTHING",
                            (tenant, f"FAKE tenant {code}"))
                cur.execute("INSERT INTO clients (id, code, name, tenant_id) VALUES (%s, %s, %s, %s) "
                            "ON CONFLICT (id) DO NOTHING", (client, code, f"FAKE client {code}", tenant))
        _run(admin, UP)
    finally:
        admin.close()


def tearDownModule() -> None:
    url = _require_safe_url()
    admin = _connect(url)
    try:
        with admin.cursor() as cur:
            _delete_rows(cur, (TENANT_A, TENANT_B))
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP,))
            if cur.fetchone() is not None:
                cur.execute(f"DROP OWNED BY {APP}")
                cur.execute(f"DROP ROLE {APP}")
            cur.execute("DELETE FROM clients WHERE id = ANY(%s::uuid[])", ([CLIENT_A, CLIENT_B],))
            cur.execute("DELETE FROM tenants WHERE id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
        if _E2_WAS_APPLIED:
            _run(admin, UP)
            _run(admin, E2_UP)
    finally:
        admin.close()


class _Admin(unittest.TestCase):
    url: str
    admin: Any

    @classmethod
    def setUpClass(cls) -> None:
        cls.url = _require_safe_url()
        cls.admin = _connect(cls.url)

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
    def as_role(self, role: str, tenant: str | None, *, rls: str | None = None) -> Iterator[Any]:
        """One transaction as `role` (SET LOCAL ROLE) with the GUCs a session would set. Always rolled back."""
        conn = _connect(self.url, autocommit=False)
        try:
            with conn.cursor() as cur:
                cur.execute(f"SET LOCAL ROLE {role}")
                if tenant is not None:
                    cur.execute("SELECT set_config('app.tenant_id', %s, true)", (tenant,))
                if rls is not None:
                    cur.execute("SELECT set_config('app.meta_tenant_rls', %s, true)", (rls,))
                yield cur
        finally:
            conn.rollback()
            conn.close()

    @staticmethod
    def refused(cur: Any, sql: str, params: Any = None) -> str:
        cur.execute("SAVEPOINT content_e1_refused")
        try:
            cur.execute(sql, params)
        except Exception as exc:  # noqa: BLE001 - the caller checks the error text
            cur.execute("ROLLBACK TO SAVEPOINT content_e1_refused")
            return str(exc)
        raise AssertionError(f"statement was not refused: {sql}")


class TestMigrationCycle(_Admin):
    def state(self) -> dict[str, Any]:
        new = list(TABLES)
        return {
            "tables": self.all("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY(%s) "
                               "ORDER BY 1", new),
            "columns": self.all("SELECT table_name, column_name, data_type, is_nullable, column_default "
                                "FROM information_schema.columns WHERE table_schema = 'public' "
                                "AND table_name = ANY(%s) ORDER BY 1, 2", new),
            "rls": self.all("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class "
                            "WHERE relname = ANY(%s) AND relkind = 'r' ORDER BY 1", new),
            "policies": self.all("SELECT tablename, policyname, permissive, roles::text, cmd, qual, with_check "
                                 "FROM pg_policies WHERE tablename = ANY(%s) ORDER BY 1, 2", new),
            "triggers": self.all("SELECT tgrelid::regclass::text, tgname, pg_get_triggerdef(oid) FROM pg_trigger "
                                 "WHERE NOT tgisinternal AND tgrelid::regclass::text = ANY(%s) ORDER BY 1, 2", new),
            "indexes": self.all("SELECT tablename, indexname, indexdef FROM pg_indexes WHERE tablename = ANY(%s) "
                                "ORDER BY 1, 2", new),
            "constraints": self.all("SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid) "
                                    "FROM pg_constraint WHERE conrelid::regclass::text = ANY(%s) ORDER BY 1, 2", new),
            "function": self.one("SELECT pg_get_functiondef(to_regprocedure('ptt_content_tenant_from_client()')) "
                                 "WHERE to_regprocedure('ptt_content_tenant_from_client()') IS NOT NULL"),
            "editor": self.all("SELECT role_code, display_name, caps FROM tenant_role_templates "
                               "WHERE role_code = 'editor'"),
            "version": self.one("SELECT COUNT(*) FROM schema_migrations WHERE version = 'content-gd1-schema'")[0],
        }

    def reused(self) -> dict[str, Any]:
        tables = list(REUSED)
        return {
            "columns": self.all("SELECT table_name, column_name, data_type, is_nullable, column_default "
                                "FROM information_schema.columns WHERE table_schema = 'public' "
                                "AND table_name = ANY(%s) ORDER BY 1, 2", tables),
            "rls": self.all("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class "
                            "WHERE relname = ANY(%s) AND relkind = 'r' ORDER BY 1", tables),
            "policies": self.all("SELECT tablename, policyname, permissive, roles::text, cmd, qual, with_check "
                                 "FROM pg_policies WHERE tablename = ANY(%s) ORDER BY 1, 2", tables),
            "indexes": self.all("SELECT tablename, indexname, indexdef FROM pg_indexes WHERE tablename = ANY(%s) "
                                "ORDER BY 1, 2", tables),
            "triggers": self.all("SELECT tgrelid::regclass::text, tgname FROM pg_trigger WHERE NOT tgisinternal "
                                 "AND tgrelid::regclass::text = ANY(%s) ORDER BY 1, 2", tables),
            "rows": [self.one(f"SELECT COUNT(*) FROM {t}")[0] for t in tables],
            "templates": self.all("SELECT role_code, display_name, caps FROM tenant_role_templates "
                                  "WHERE role_code <> 'editor' ORDER BY 1"),
        }

    def seed_reused(self) -> None:
        source, claim, kit = (str(uuid.uuid4()) for _ in range(3))
        self.exec("INSERT INTO brand_kits (id, tenant_id, client_id, voice) VALUES (%s, %s, %s, 'FAKE voice')",
                  kit, TENANT_A, CLIENT_A)
        self.exec("INSERT INTO kb_sources (id, tenant_id, client_id, title, file_ref, provided_by, valid_from, "
                  "valid_to, status) VALUES (%s, %s, %s, 'FAKE source', 'fake://kb', 'FAKE', current_date, "
                  "current_date + 30, 'approved')", source, TENANT_A, CLIENT_A)
        self.exec("INSERT INTO kb_claims (id, tenant_id, client_id, kb_source_id, claim_type, text, valid_from, "
                  "valid_to) VALUES (%s, %s, %s, %s, 'feature', 'FAKE claim', current_date, current_date + 30)",
                  claim, TENANT_A, CLIENT_A, source)
        self.addCleanup(self.exec, "DELETE FROM brand_kits WHERE id = %s", kit)
        self.addCleanup(self.exec, "DELETE FROM kb_sources WHERE id = %s", source)
        self.addCleanup(self.exec, "DELETE FROM kb_claims WHERE id = %s", claim)

    def test_up_up_down_down_up_gives_back_the_same_state(self) -> None:
        self.seed_reused()
        before = self.reused()
        applied = self.state()
        self.assertEqual([t[0] for t in applied["tables"]], sorted(TABLES))
        self.assertEqual(applied["version"], 1)
        try:
            _run(self.admin, UP)
            self.assertEqual(self.state(), applied, "up is idempotent")
            _run(self.admin, DOWN)
            down = self.state()
            _run(self.admin, DOWN)
            self.assertEqual(self.state(), down, "down is idempotent")
            for key in ("tables", "columns", "rls", "policies", "triggers", "indexes", "constraints", "editor"):
                self.assertEqual(down[key], [], key)
            self.assertIsNone(down["function"])
            self.assertEqual(down["version"], 0)
            self.assertEqual(self.reused(), before, "down leaves brand_kits / kb_* / meta_client_context as they were")
        finally:
            _run(self.admin, UP)
        self.assertEqual(self.state(), applied, "up again gives back the same state")
        self.assertEqual(self.reused(), before)

    def test_first_up_refuses_a_table_it_did_not_create(self) -> None:
        _run(self.admin, DOWN)
        try:
            self.exec("CREATE TABLE content_items (id UUID PRIMARY KEY)")
            with self.assertRaises(Exception) as caught:
                _run(self.admin, UP)
            self.assertIn("already exist without this migration", str(caught.exception))
            self.exec("DROP TABLE content_items")
        finally:
            _run(self.admin, UP)
        self.assertEqual(self.state()["version"], 1)

    def test_up_refuses_an_editor_template_with_other_caps(self) -> None:
        _run(self.admin, DOWN)
        try:
            self.exec("INSERT INTO tenant_role_templates (role_code, display_name, caps) "
                      "VALUES ('editor', 'Editor', '[\"content:edit\"]'::jsonb)")
            with self.assertRaises(Exception) as caught:
                _run(self.admin, UP)
            self.assertIn("editor already exists with other caps", str(caught.exception))
            _run(self.admin, DOWN)
            self.assertEqual(self.all("SELECT caps FROM tenant_role_templates WHERE role_code = 'editor'"),
                             [(["content:edit"],)], "down only removes the editor template E1 added")
            self.exec("DELETE FROM tenant_role_templates WHERE role_code = 'editor'")
        finally:
            _run(self.admin, UP)

    def test_down_stops_when_editor_is_assigned(self) -> None:
        aid = str(uuid.uuid4())
        self.exec("INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) "
                  "VALUES (%s, %s, 'fake-user-e1', 'editor')", aid, TENANT_A)
        try:
            with self.assertRaises(Exception) as caught:
                _run(self.admin, DOWN)
            self.assertIn("editor role is assigned", str(caught.exception))
            self.assertEqual(self.state()["version"], 1, "the failed down changed nothing")
        finally:
            self.exec("DELETE FROM tenant_role_assignments WHERE id = %s", aid)


class TestSchemaRules(_Admin):
    def test_every_new_table_has_tenant_fk_index_force_rls_and_one_strict_policy(self) -> None:
        for table in TABLES:
            with self.subTest(table=table):
                self.assertEqual(self.one("SELECT data_type, is_nullable FROM information_schema.columns "
                                          "WHERE table_name = %s AND column_name = 'tenant_id'", table),
                                 ("uuid", "NO"))
                fks = self.all("SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE contype = 'f' "
                               "AND conrelid = %s::regclass", table)
                self.assertIn(("FOREIGN KEY (tenant_id) REFERENCES tenants(id)",), fks)
                leading = self.all("SELECT i.indexrelid::regclass::text FROM pg_index i "
                                   "JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0] "
                                   "WHERE i.indrelid = %s::regclass AND a.attname = 'tenant_id'", table)
                self.assertTrue(leading, "an index led by tenant_id")
                self.assertEqual(self.one("SELECT relrowsecurity, relforcerowsecurity FROM pg_class "
                                          "WHERE oid = %s::regclass", table), (True, True))
                policies = self.all("SELECT policyname, permissive, roles::text, cmd, qual, with_check "
                                    "FROM pg_policies WHERE tablename = %s", table)
                self.assertEqual(policies, [(f"ptt_content_tenant_{table}", "PERMISSIVE", "{public}", "ALL",
                                             STRICT, STRICT)])
                self.assertNotIn("meta_tenant_rls", str(policies))

    def test_client_trigger_reads_public_clients_and_raises_on_null(self) -> None:
        body = self.one("SELECT pg_get_functiondef('ptt_content_tenant_from_client()'::regprocedure)")[0]
        self.assertIn("FROM public.clients", body)
        self.assertIn("IF client_tenant IS NULL THEN", body)
        self.assertLess(body.index("IF client_tenant IS NULL THEN"), body.index("NEW.tenant_id := client_tenant"))
        self.assertNotIn("SECURITY DEFINER", body.upper())
        triggers = self.all("SELECT tgrelid::regclass::text FROM pg_trigger WHERE NOT tgisinternal "
                            "AND tgfoid = 'ptt_content_tenant_from_client()'::regprocedure ORDER BY 1")
        self.assertEqual([t[0] for t in triggers], sorted(CLIENT_TABLES))

    def test_no_grant_to_the_application_roles(self) -> None:
        grants = self.all("SELECT table_name, grantee FROM information_schema.role_table_grants "
                          "WHERE table_name = ANY(%s) AND grantee NOT IN (current_user, 'postgres')", list(TABLES))
        self.assertEqual([g for g in grants if g[1] != APP], [])


class TestEditorRole(_Admin):
    def test_editor_has_exactly_two_caps_and_nobody_assigned(self) -> None:
        self.assertEqual(self.all("SELECT display_name, caps FROM tenant_role_templates WHERE role_code = 'editor'"),
                         [("Editor", EDITOR_CAPS)])
        self.assertEqual(self.one("SELECT COUNT(*) FROM tenant_role_assignments WHERE role_code = 'editor'")[0], 0)

    def test_other_templates_keep_their_caps(self) -> None:
        caps = dict(self.all("SELECT role_code, caps FROM tenant_role_templates"))
        self.assertIn("content:approve_ca2_am", caps["account_manager"])
        self.assertIn("content:approve_ca3", caps["approver"])
        self.assertFalse([code for code, c in caps.items()
                          if code != "editor" and ("content:approve_ca1" in c or "content:approve_ca2_editor" in c)])


class TestTenantIsolation(_Admin):
    """APP is a fresh NOLOGIN NOSUPERUSER NOBYPASSRLS role with plain DML rights on the 14 tables."""

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        with cls.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP,))
            if cur.fetchone() is None:
                cur.execute(f"CREATE ROLE {APP} NOLOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {', '.join(TABLES)} TO {APP}")
            cur.execute(f"GRANT SELECT ON clients TO {APP}")
            _delete_rows(cur, (TENANT_A, TENANT_B))
            cls.rows = {TENANT_A: _insert_chain(cur, TENANT_A, CLIENT_A),
                        TENANT_B: _insert_chain(cur, TENANT_B, CLIENT_B)}

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            _delete_rows(cur, (TENANT_A, TENANT_B))
            cur.execute(f"REVOKE ALL ON {', '.join(TABLES)}, clients FROM {APP}")
        super().tearDownClass()

    def ids(self, table: str) -> list[str]:
        return [self.rows[TENANT_A][table], self.rows[TENANT_B][table]]

    def test_role_is_bound_by_rls(self) -> None:
        self.assertEqual(self.one("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = %s", APP),
                         (False, False))

    def test_each_tenant_sees_only_its_rows_whatever_meta_tenant_rls_says(self) -> None:
        for tenant in (TENANT_A, TENANT_B):
            for rls in (None, "on", "off"):
                with self.as_role(APP, tenant, rls=rls) as cur:
                    for table in TABLES:
                        with self.subTest(tenant=tenant, rls=rls, table=table):
                            cur.execute(f"SELECT tenant_id::text FROM {table} WHERE id = ANY(%s::uuid[])",
                                        (self.ids(table),))
                            self.assertEqual([r[0] for r in cur.fetchall()], [tenant])

    def test_without_tenant_nothing_is_visible_or_writable(self) -> None:
        parents = _parents(self.rows[TENANT_A])
        for tenant in (None, ""):
            for rls in (None, "off"):
                with self.as_role(APP, tenant, rls=rls) as cur:
                    for table in TABLES:
                        with self.subTest(tenant=tenant, rls=rls, table=table):
                            cur.execute(f"SELECT COUNT(*) FROM {table}")
                            self.assertEqual(cur.fetchone()[0], 0)
                            error = self.refused(cur, INSERT[table], _params(TENANT_A, CLIENT_A, parents))
                            self.assertIn("row-level security", error)
                            cur.execute(f"UPDATE {table} SET tenant_id = tenant_id WHERE id = ANY(%s::uuid[])",
                                        (self.ids(table),))
                            self.assertEqual(cur.rowcount, 0)
                            cur.execute(f"DELETE FROM {table} WHERE id = ANY(%s::uuid[])", (self.ids(table),))
                            self.assertEqual(cur.rowcount, 0)
        self.assert_rows_intact()

    def test_cross_tenant_writes_are_blocked(self) -> None:
        b_parents = _parents(self.rows[TENANT_B])
        with self.as_role(APP, TENANT_A) as cur:
            for table in TABLES:
                with self.subTest(table=table, case="insert as tenant B"):
                    error = self.refused(cur, INSERT[table], _params(TENANT_B, CLIENT_B, b_parents))
                    self.assertIn("row-level security", error)
                with self.subTest(table=table, case="update / delete tenant B rows"):
                    b_id = self.rows[TENANT_B][table]
                    cur.execute(f"UPDATE {table} SET tenant_id = tenant_id WHERE id = %s", (b_id,))
                    self.assertEqual(cur.rowcount, 0)
                    cur.execute(f"DELETE FROM {table} WHERE id = %s", (b_id,))
                    self.assertEqual(cur.rowcount, 0)
                with self.subTest(table=table, case="move own row to tenant B"):
                    self.refused(cur, f"UPDATE {table} SET tenant_id = %s WHERE id = %s",
                                 (TENANT_B, self.rows[TENANT_A][table]))
        self.assert_rows_intact()

    def test_child_rows_cannot_point_at_a_parent_of_another_tenant(self) -> None:
        a_parents = _parents(self.rows[TENANT_A])
        mixed = {**a_parents, **_parents(self.rows[TENANT_B])}
        # B's chain asset already has its provenance row (UNIQUE asset_id); use a B asset without one.
        spare = _params(TENANT_B, CLIENT_B, mixed)
        with self.admin.cursor() as cur:
            cur.execute(INSERT["content_assets"], spare)
        self.addCleanup(self.exec, "DELETE FROM content_assets WHERE id = %s", spare["id"])
        mixed["asset"] = spare["id"]
        children = [t for t in TABLES if t not in CLIENT_TABLES and t != "business_calendars"]
        with self.as_role(APP, TENANT_A) as cur:
            for table in children:
                with self.subTest(table=table):
                    error = self.refused(cur, INSERT[table], _params(TENANT_A, CLIENT_A, mixed))
                    self.assertIn("foreign key", error)
            for table in ("content_calendar", "content_items", "content_trust_scores"):
                with self.subTest(table=table):
                    error = self.refused(cur, INSERT[table], _params(TENANT_A, CLIENT_A, mixed))
                    self.assertIn("foreign key", error)

    def test_own_tenant_reads_and_writes_work(self) -> None:
        with self.as_role(APP, TENANT_A) as cur:
            cur.execute("DELETE FROM business_calendars WHERE tenant_id = %s", (TENANT_A,))
            self.assertEqual(cur.rowcount, 1)
            ids = _insert_chain(cur, TENANT_A, CLIENT_A)
            for table in TABLES:
                cur.execute(f"SELECT tenant_id::text FROM {table} WHERE id = %s", (ids[table],))
                self.assertEqual(cur.fetchone()[0], TENANT_A, table)
            cur.execute("INSERT INTO content_pillars (client_id, name, objective) "
                        "VALUES (%s, 'FAKE pillar no tenant', 'lead') RETURNING tenant_id::text", (CLIENT_A,))
            self.assertEqual(cur.fetchone()[0], TENANT_A, "the trigger fills tenant_id from the client")

    def assert_rows_intact(self) -> None:
        for tenant, ids in self.rows.items():
            for table, row_id in ids.items():
                self.assertEqual(self.one(f"SELECT tenant_id::text FROM {table} WHERE id = %s", row_id),
                                 (tenant,), table)


class TestTenantFromClientTrigger(_Admin):
    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        with cls.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP,))
            if cur.fetchone() is None:
                cur.execute(f"CREATE ROLE {APP} NOLOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT SELECT, INSERT, UPDATE ON {', '.join(CLIENT_TABLES)} TO {APP}")
            cur.execute(f"GRANT SELECT ON clients TO {APP}")
            _delete_rows(cur, (TENANT_A, TENANT_B))
            cls.rows = {TENANT_A: _insert_chain(cur, TENANT_A, CLIENT_A),
                        TENANT_B: _insert_chain(cur, TENANT_B, CLIENT_B)}

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            _delete_rows(cur, (TENANT_A, TENANT_B))
            cur.execute(f"REVOKE ALL ON {', '.join(CLIENT_TABLES)}, clients FROM {APP}")
        super().tearDownClass()

    def test_client_of_tenant_b_not_visible_raises_on_insert_and_update(self) -> None:
        parents = _parents(self.rows[TENANT_A])
        with self.as_role(APP, TENANT_A, rls="on") as cur:
            cur.execute("SELECT COUNT(*) FROM clients WHERE id = ANY(%s::uuid[])", ([CLIENT_A, CLIENT_B],))
            self.assertEqual(cur.fetchone()[0], 1, "with app.meta_tenant_rls=on the role sees only its client")
            for table in CLIENT_TABLES:
                with self.subTest(table=table, case="insert"):
                    params = _params(TENANT_A, CLIENT_B, parents)
                    params["tenant"] = None
                    error = self.refused(cur, INSERT[table], params)
                    self.assertIn("is not visible or has no tenant", error)
                    error = self.refused(cur, INSERT[table], _params(TENANT_A, CLIENT_B, parents))
                    self.assertIn("is not visible or has no tenant", error)
                with self.subTest(table=table, case="update"):
                    error = self.refused(cur, f"UPDATE {table} SET client_id = %s WHERE id = %s",
                                         (CLIENT_B, self.rows[TENANT_A][table]))
                    self.assertIn("is not visible or has no tenant", error)

    def test_unknown_client_raises(self) -> None:
        with self.as_role(APP, TENANT_A) as cur:
            error = self.refused(cur, INSERT["content_pillars"], _params(TENANT_A, str(uuid.uuid4()), {}))
            self.assertIn("is not visible or has no tenant", error)

    def test_visible_client_of_another_tenant_is_still_refused(self) -> None:
        parents = _parents(self.rows[TENANT_A])
        with self.as_role(APP, TENANT_A, rls="off") as cur:
            cur.execute("SELECT COUNT(*) FROM clients WHERE id = %s", (CLIENT_B,))
            self.assertEqual(cur.fetchone()[0], 1, "legacy clients policy lets the role see client B")
            for table in CLIENT_TABLES:
                with self.subTest(table=table):
                    error = self.refused(cur, INSERT[table], _params(TENANT_A, CLIENT_B, parents))
                    self.assertIn("does not match the tenant of its client", error)
                    params = _params(TENANT_A, CLIENT_B, parents)
                    params["tenant"] = None
                    error = self.refused(cur, INSERT[table], params)
                    self.assertIn("row-level security", error)

    def test_superuser_mismatch_is_refused_too(self) -> None:
        with self.assertRaises(Exception) as caught:
            self.exec("INSERT INTO content_pillars (tenant_id, client_id, name, objective) "
                      "VALUES (%s, %s, 'FAKE mismatch', 'lead')", TENANT_B, CLIENT_A)
        self.assertIn("does not match the tenant of its client", str(caught.exception))


if __name__ == "__main__":
    unittest.main()
