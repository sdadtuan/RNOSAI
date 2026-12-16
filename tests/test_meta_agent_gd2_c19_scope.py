"""C19 commit 1: a client must belong to the session tenant, whatever the role.

staff_user_clients has no tenant_id, so an assignment row alone proves nothing
about the tenant. These tests cover that with two tenants. The Postgres part
applies the real DDL files and runs only against a throwaway database named in
PTT_META_TENANT_TEST_DATABASE_URL (the database name must contain "test").
"""
from __future__ import annotations

import os
import unittest
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from ptt_meta.autonomy import ActorSession
from ptt_meta.chat_read import ask, run_tool
from ptt_meta.client_scope import client_in_tenant, staff_assigned
from ptt_meta.tenant_scope import TENANT_RLS_FLAG

ROOT = Path(__file__).resolve().parents[1]
TENANT_A = "00000000-0000-4000-8000-0000000019a1"
TENANT_B = "00000000-0000-4000-8000-0000000019b1"
CLIENT_A1 = "00000000-0000-4000-8000-0000000019c1"
CLIENT_A2 = "00000000-0000-4000-8000-0000000019c2"
CLIENT_B1 = "00000000-0000-4000-8000-0000000019d1"
BUYER = "00000000-0000-4000-8000-0000000019e1"
MANAGER = "00000000-0000-4000-8000-0000000019e2"
APPROVER = "00000000-0000-4000-8000-0000000019e3"
ADMIN = "00000000-0000-4000-8000-0000000019e4"
NO_ROW_BUYER = "00000000-0000-4000-8000-0000000019e5"
STAFF = {
    BUYER: "media_buyer",
    MANAGER: "account_manager",
    APPROVER: "approver",
    ADMIN: "admin_tenant",
    NO_ROW_BUYER: "media_buyer",
}
ASSIGNMENTS = ((BUYER, CLIENT_A1), (BUYER, CLIENT_B1), (MANAGER, CLIENT_A1))
CAPS = ("meta_agent_memory:read",)
DDL_ASSIGNMENT = ROOT / "docs/specs/2026-08-07-postgresql-ddl-staff-user-clients.sql"
DDL_STAFF = ROOT / "docs/specs/2026-07-20-postgresql-ddl-staff-auth.sql"
TENANT_UP = ROOT / "docs/specs/2026-12-15-meta-agent-tenant.sql"
TENANT_NOTNULL = ROOT / "docs/specs/2026-12-15-meta-agent-tenant-notnull.sql"


def session(tenant: str, client: str, actor: str, role: str) -> ActorSession:
    return ActorSession(tenant, client, actor, role, CAPS)


class ScopeConn:
    """In-memory stand-in that answers only the scope queries of client_scope."""

    def __init__(
        self,
        clients: dict[str, str],
        assignments: tuple[tuple[str, str], ...] = (),
        *,
        staff_tenants: dict[str, str] | None = None,
        tables: tuple[str, ...] = ("clients", "staff_user_clients", "staff_users"),
        clients_have_tenant: bool = True,
    ) -> None:
        self.clients = clients
        self.assignments = set(assignments)
        self.staff_tenants = staff_tenants
        self.tables = tables
        self.clients_have_tenant = clients_have_tenant
        self.sql: list[str] = []
        self.rollbacks = 0

    def cursor(self) -> "ScopeConn":
        return self

    def __enter__(self) -> "ScopeConn":
        return self

    def __exit__(self, *exc: object) -> None:
        return None

    def rollback(self) -> None:
        self.rollbacks += 1

    def execute(self, sql: str, params: tuple = ()) -> None:
        text = " ".join(sql.split()).lower()
        self.sql.append(text)
        self._row: tuple | None = (None,)
        if "to_regclass" in text:
            name = params[0].split(".")[1]
            self._row = (name,) if name in self.tables else (None,)
        elif "information_schema.columns" in text:
            table, column = params
            has = column == "tenant_id" and (
                (table == "clients" and self.clients_have_tenant)
                or (table == "staff_users" and self.staff_tenants is not None)
            )
            self._row = (1,) if has else None
        elif "from staff_user_clients" in text:
            actor, client, tenant = params[0], params[1], params[2]
            ok = (actor, client) in self.assignments and self.clients.get(client) == tenant
            if "su.tenant_id" in text:
                ok = ok and (self.staff_tenants or {}).get(actor) == params[3]
            self._row = (1,) if ok else None
        elif "from clients" in text:
            client, tenant = params
            self._row = (1,) if self.clients.get(client) == tenant else None

    def fetchone(self) -> tuple | None:
        return self._row


def _reader(seen: list[dict]) -> Any:
    def read(args: dict) -> dict:
        seen.append(dict(args))
        return {"numbers": [{"type": "count", "value": 3, "ref": "leads"}]}

    return read


def _run(sess: ActorSession, client: str | None, conn: Any) -> tuple[dict, list[dict]]:
    seen: list[dict] = []
    args = {"client_id": client} if client else {}
    out = run_tool("get_insights", sess, args, {"get_insights": _reader(seen)}, conn)
    return out, seen


class TestScopeRules(unittest.TestCase):
    """Rules against the in-memory connection. Runs everywhere."""

    clients = {CLIENT_A1: TENANT_A, CLIENT_A2: TENANT_A, CLIENT_B1: TENANT_B}

    def test_without_a_connection_every_role_is_denied(self) -> None:
        for actor, role in list(STAFF.items()) + [(CLIENT_A1, "client_viewer"), (CLIENT_A1, "client_approver")]:
            with self.subTest(role=role):
                out, seen = _run(session(TENANT_A, CLIENT_A1, actor, role), CLIENT_A1, None)
                self.assertFalse(out["ok"])
                self.assertEqual(out["reason"], "client_scope_denied")
                self.assertEqual(seen, [])

    def test_admin_sees_only_clients_of_its_own_tenant(self) -> None:
        conn = ScopeConn(self.clients)
        admin = session(TENANT_A, CLIENT_A1, ADMIN, "admin_tenant")
        self.assertTrue(_run(admin, CLIENT_A2, conn)[0]["ok"])
        out, seen = _run(admin, CLIENT_B1, conn)
        self.assertEqual(out["reason"], "client_scope_denied")
        self.assertEqual(seen, [])
        tenant_wide, seen = _run(admin, None, conn)
        self.assertTrue(tenant_wide["ok"])
        self.assertEqual(seen[0]["tenant_id"], TENANT_A)
        self.assertNotIn("client_id", seen[0])

    def test_assignment_row_of_another_tenant_client_is_not_enough(self) -> None:
        conn = ScopeConn(self.clients, ASSIGNMENTS)
        buyer = session(TENANT_A, CLIENT_A1, BUYER, "media_buyer")
        self.assertTrue(_run(buyer, CLIENT_A1, conn)[0]["ok"])
        out, seen = _run(buyer, CLIENT_B1, conn)
        self.assertEqual(out["reason"], "client_scope_denied")
        self.assertEqual(seen, [])

    def test_staff_without_a_row_are_denied_and_the_reader_gets_the_checked_client(self) -> None:
        conn = ScopeConn(self.clients, ASSIGNMENTS)
        for actor, role in ((NO_ROW_BUYER, "media_buyer"), (APPROVER, "approver"), (MANAGER, "account_manager")):
            with self.subTest(role=role):
                out, _ = _run(session(TENANT_A, CLIENT_A1, actor, role), CLIENT_A2, conn)
                self.assertEqual(out["reason"], "client_scope_denied")
        manager = session(TENANT_A, CLIENT_A1, MANAGER, "account_manager")
        out, seen = _run(manager, None, conn)
        self.assertTrue(out["ok"])
        self.assertEqual(seen[0]["client_id"], CLIENT_A1)

    def test_client_roles_need_their_own_client_inside_the_tenant(self) -> None:
        conn = ScopeConn(self.clients)
        for role in ("client_viewer", "client_approver"):
            with self.subTest(role=role):
                ok, _ = _run(session(TENANT_A, CLIENT_A1, "p-1", role), None, conn)
                self.assertTrue(ok["ok"])
                other_client, _ = _run(session(TENANT_A, CLIENT_A1, "p-1", role), CLIENT_A2, conn)
                self.assertEqual(other_client["reason"], "client_scope_denied")
                foreign, seen = _run(session(TENANT_A, CLIENT_B1, "p-1", role), None, conn)
                self.assertEqual(foreign["reason"], "client_scope_denied")
                self.assertEqual(seen, [])

    def test_staff_tenant_column_is_enforced_only_when_it_exists(self) -> None:
        mismatch = ScopeConn(self.clients, ASSIGNMENTS, staff_tenants={BUYER: TENANT_B})
        self.assertFalse(staff_assigned(mismatch, TENANT_A, BUYER, CLIENT_A1))
        match = ScopeConn(self.clients, ASSIGNMENTS, staff_tenants={BUYER: TENANT_A})
        self.assertTrue(staff_assigned(match, TENANT_A, BUYER, CLIENT_A1))
        self.assertTrue(any("su.tenant_id" in sql for sql in match.sql))
        plain = ScopeConn(self.clients, ASSIGNMENTS)
        self.assertTrue(staff_assigned(plain, TENANT_A, BUYER, CLIENT_A1))
        self.assertFalse(any("su.tenant_id" in sql for sql in plain.sql))

    def test_missing_table_or_tenant_column_or_bad_uuid_denies(self) -> None:
        no_assignment = ScopeConn(self.clients, ASSIGNMENTS, tables=("clients", "staff_users"))
        self.assertFalse(staff_assigned(no_assignment, TENANT_A, BUYER, CLIENT_A1))
        no_clients = ScopeConn(self.clients, ASSIGNMENTS, tables=("staff_user_clients",))
        self.assertFalse(client_in_tenant(no_clients, TENANT_A, CLIENT_A1))
        no_column = ScopeConn(self.clients, ASSIGNMENTS, clients_have_tenant=False)
        self.assertFalse(client_in_tenant(no_column, TENANT_A, CLIENT_A1))
        self.assertFalse(staff_assigned(no_column, TENANT_A, BUYER, CLIENT_A1))
        conn = ScopeConn(self.clients, ASSIGNMENTS)
        self.assertFalse(staff_assigned(conn, TENANT_A, "not-a-uuid", CLIENT_A1))
        self.assertFalse(client_in_tenant(conn, "", CLIENT_A1))
        self.assertFalse(client_in_tenant(conn, TENANT_A, ""))

    def test_a_database_error_denies_and_clears_the_transaction(self) -> None:
        class Broken(ScopeConn):
            def execute(self, sql: str, params: tuple = ()) -> None:
                if "to_regclass" in sql:
                    raise RuntimeError("boom")
                super().execute(sql, params)

        broken = Broken(self.clients, ASSIGNMENTS)
        self.assertFalse(client_in_tenant(broken, TENANT_A, CLIENT_A1))
        self.assertEqual(broken.rollbacks, 1)

    def test_ask_uses_scope_conn_but_never_skips_the_check(self) -> None:
        os.environ["PTT_META_AGENT_CHAT_ENABLED"] = "1"
        self.addCleanup(os.environ.pop, "PTT_META_AGENT_CHAT_ENABLED", None)
        seen: list[dict] = []
        admin = session(TENANT_A, CLIENT_A1, ADMIN, "admin_tenant")
        denied = ask(
            admin,
            "tóm tắt",
            tool_name="get_insights",
            tool_args={"client_id": CLIENT_B1},
            catalog={"get_insights": _reader(seen)},
            scope_conn=ScopeConn(self.clients),
        )
        self.assertEqual(denied["reason"], "client_scope_denied")
        self.assertEqual(seen, [])
        no_proof = ask(
            admin,
            "tóm tắt",
            tool_name="get_insights",
            tool_args={"client_id": CLIENT_A1},
            catalog={"get_insights": _reader(seen)},
        )
        self.assertEqual(no_proof["reason"], "client_scope_denied")
        self.assertEqual(seen, [])


def _database_url() -> str | None:
    url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL", "").strip()
    return url or None


def _dbname(url: str) -> str:
    return url.rsplit("/", 1)[-1].split("?", 1)[0]


@contextmanager
def two_tenant_schema(url: str) -> Iterator[Any]:
    """Real DDL files on a throwaway database. Yields (admin_conn, app_conn)."""
    import psycopg2
    from psycopg2.extensions import make_dsn

    admin = psycopg2.connect(url, connect_timeout=3)
    admin.autocommit = True
    app = None
    try:
        with admin.cursor() as cur:
            for table in ("staff_user_clients", "staff_users", "clients"):
                cur.execute(f"DROP TABLE IF EXISTS {table} CASCADE")
            cur.execute("DROP TABLE IF EXISTS tenants CASCADE")
            cur.execute("CREATE TABLE clients (id UUID PRIMARY KEY, name TEXT NOT NULL DEFAULT '')")
            cur.execute("SELECT set_config('app.default_tenant_id', %s, false)", (TENANT_A,))
            cur.execute(TENANT_UP.read_text(encoding="utf-8"))
            cur.execute("INSERT INTO tenants (id, name) VALUES (%s::uuid, 'other') ON CONFLICT (id) DO NOTHING", (TENANT_B,))
            cur.execute(TENANT_NOTNULL.read_text(encoding="utf-8"))
            cur.execute(DDL_STAFF.read_text(encoding="utf-8"))
            cur.execute(DDL_ASSIGNMENT.read_text(encoding="utf-8"))
            for client, tenant in ((CLIENT_A1, TENANT_A), (CLIENT_A2, TENANT_A), (CLIENT_B1, TENANT_B)):
                cur.execute(
                    "INSERT INTO clients (id, name, tenant_id) VALUES (%s::uuid, 'fixture', %s::uuid)",
                    (client, tenant),
                )
            for staff in STAFF:
                cur.execute(
                    """
                    INSERT INTO staff_users (id, email, password_hash, display_name, position_id)
                    VALUES (%s::uuid, %s, 'not-used', 'fixture', 0)
                    """,
                    (staff, f"{staff}@scope.invalid"),
                )
            for user, client in ASSIGNMENTS:
                cur.execute(
                    "INSERT INTO staff_user_clients (user_id, client_id, granted_by) VALUES (%s::uuid, %s::uuid, 'fixture')",
                    (user, client),
                )
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = 'c19_scope_app'")
            if cur.fetchone() is None:
                cur.execute("CREATE ROLE c19_scope_app LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute("GRANT SELECT ON clients, staff_users, staff_user_clients, tenants TO c19_scope_app")
        app = psycopg2.connect(make_dsn(url, user="c19_scope_app"), connect_timeout=3)
        app.autocommit = True
        yield admin, app
    finally:
        if app is not None:
            app.close()
        with admin.cursor() as cur:
            for table in ("staff_user_clients", "staff_users", "clients"):
                cur.execute(f"DROP TABLE IF EXISTS {table} CASCADE")
            cur.execute("DROP TABLE IF EXISTS tenants CASCADE")
        admin.close()


class TestTwoTenantsOnPostgres(unittest.TestCase):
    def setUp(self) -> None:
        self.url = _database_url()
        if not self.url:
            self.skipTest("PTT_META_TENANT_TEST_DATABASE_URL is not set")
        if "test" not in _dbname(self.url):
            self.skipTest("refusing a database whose name does not contain 'test'")
        self.rls = os.environ.get(TENANT_RLS_FLAG)

    def tearDown(self) -> None:
        if self.rls is None:
            os.environ.pop(TENANT_RLS_FLAG, None)
        else:
            os.environ[TENANT_RLS_FLAG] = self.rls

    def test_matrix_with_and_without_row_level_security(self) -> None:
        for flag in ("0", "1"):
            os.environ[TENANT_RLS_FLAG] = flag
            with two_tenant_schema(self.url) as (_, app):
                with self.subTest(rls=flag):
                    self._matrix(app)

    def _matrix(self, conn: Any) -> None:
        def ok(sess: ActorSession, client: str | None) -> bool:
            return bool(_run(sess, client, conn)[0]["ok"])

        admin_a = session(TENANT_A, CLIENT_A1, ADMIN, "admin_tenant")
        admin_b = session(TENANT_B, CLIENT_B1, ADMIN, "admin_tenant")
        self.assertTrue(ok(admin_a, CLIENT_A1) and ok(admin_a, CLIENT_A2))
        self.assertFalse(ok(admin_a, CLIENT_B1))
        self.assertTrue(ok(admin_b, CLIENT_B1))
        self.assertFalse(ok(admin_b, CLIENT_A1))
        buyer = session(TENANT_A, CLIENT_A1, BUYER, "media_buyer")
        self.assertTrue(ok(buyer, CLIENT_A1))
        self.assertFalse(ok(buyer, CLIENT_B1), "assignment row of a client of another tenant")
        self.assertFalse(ok(buyer, CLIENT_A2), "no assignment row")
        buyer_in_b = session(TENANT_B, CLIENT_B1, BUYER, "media_buyer")
        self.assertTrue(ok(buyer_in_b, CLIENT_B1), "the same user assigned in the other tenant")
        self.assertFalse(ok(buyer_in_b, CLIENT_A1))
        self.assertTrue(ok(session(TENANT_A, CLIENT_A1, MANAGER, "account_manager"), CLIENT_A1))
        for actor, role in ((NO_ROW_BUYER, "media_buyer"), (APPROVER, "approver"), (MANAGER, "account_manager")):
            self.assertFalse(ok(session(TENANT_A, CLIENT_A1, actor, role), CLIENT_A2), role)
        for actor, role in ((NO_ROW_BUYER, "media_buyer"), (APPROVER, "approver")):
            self.assertFalse(ok(session(TENANT_A, CLIENT_A1, actor, role), CLIENT_A1), role)
        for role in ("client_viewer", "client_approver"):
            self.assertTrue(ok(session(TENANT_A, CLIENT_A1, "p-1", role), None), role)
            self.assertFalse(ok(session(TENANT_A, CLIENT_A1, "p-1", role), CLIENT_A2), role)
            self.assertFalse(ok(session(TENANT_A, CLIENT_B1, "p-1", role), None), role)
        self.assertFalse(ok(session(TENANT_A, CLIENT_A1, "not-a-uuid", "media_buyer"), CLIENT_A1))
        self.assertTrue(ok(buyer, CLIENT_A1), "the connection still works after a denial")

    def test_staff_tenant_column_binds_the_staff_user_when_present(self) -> None:
        os.environ[TENANT_RLS_FLAG] = "0"
        with two_tenant_schema(self.url) as (admin, app):
            with admin.cursor() as cur:
                cur.execute("ALTER TABLE staff_users ADD COLUMN tenant_id UUID")
                cur.execute("UPDATE staff_users SET tenant_id = %s::uuid WHERE id = %s::uuid", (TENANT_B, BUYER))
                cur.execute("GRANT SELECT ON staff_users TO c19_scope_app")
            self.assertFalse(staff_assigned(app, TENANT_A, BUYER, CLIENT_A1))
            with admin.cursor() as cur:
                cur.execute("UPDATE staff_users SET tenant_id = %s::uuid WHERE id = %s::uuid", (TENANT_A, BUYER))
            self.assertTrue(staff_assigned(app, TENANT_A, BUYER, CLIENT_A1))

    def test_ask_end_to_end_with_the_database_scope(self) -> None:
        os.environ[TENANT_RLS_FLAG] = "1"
        os.environ["PTT_META_AGENT_CHAT_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_LLM_ENABLED"] = "1"
        self.addCleanup(os.environ.pop, "PTT_META_AGENT_CHAT_ENABLED", None)
        self.addCleanup(os.environ.pop, "PTT_META_AGENT_LLM_ENABLED", None)
        from decimal import Decimal

        zero = {key: Decimal("0") for key in ("platform_day", "platform_month", "tenant_day", "tenant_month", "role_month")}
        zero["role_cap"] = Decimal("5")

        class Mock:
            def __call__(self, request: dict) -> dict:
                return {"ok": True, "text": "Có 3 leads.", "input_tokens": 20, "output_tokens": 8}

        with two_tenant_schema(self.url) as (_, app):
            seen: list[dict] = []
            buyer = session(TENANT_A, CLIENT_A1, BUYER, "media_buyer")
            allowed = ask(
                buyer,
                "tóm tắt",
                tool_name="get_insights",
                tool_args={"client_id": CLIENT_A1},
                catalog={"get_insights": _reader(seen)},
                transport=Mock(),
                scope_conn=app,
                _test_ledger={"spent": dict(zero), "rows": []},
                input_tokens=20,
                output_tokens_estimate=8,
            )
            self.assertTrue(allowed["ok"])
            blocked = ask(
                buyer,
                "tóm tắt",
                tool_name="get_insights",
                tool_args={"client_id": CLIENT_B1},
                catalog={"get_insights": _reader(seen)},
                transport=Mock(),
                scope_conn=app,
                _test_ledger={"spent": dict(zero), "rows": []},
            )
            self.assertEqual(blocked["reason"], "client_scope_denied")
            self.assertEqual([item["client_id"] for item in seen], [CLIENT_A1])


if __name__ == "__main__":
    unittest.main()
