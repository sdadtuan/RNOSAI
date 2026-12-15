"""B3: tenant RLS, application filter, and up/down migrations."""
from __future__ import annotations

import os
import re
import unittest
import uuid
from pathlib import Path
from unittest.mock import MagicMock, patch

from ptt_meta.tenant_scope import (
    TENANT_RLS_FLAG,
    TenantScopeDenied,
    app_tenant_predicate,
    apply_connection_scope,
    bind_tenant,
    job_insert_meta_alert,
    job_list_meta_alert_ids,
    tenant_context,
    tenant_rls_enabled,
)

SCOPED_TABLES = (
    "clients",
    "client_channel_accounts",
    "daily_performance",
    "meta_alerts",
    "campaign_write_requests",
    "meta_report_schedules",
)

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs/specs/2026-12-15-meta-agent-tenant.sql"
DOWN = ROOT / "docs/specs/2026-12-15-meta-agent-tenant.down.sql"
UP_NN = ROOT / "docs/specs/2026-12-15-meta-agent-tenant-notnull.sql"
DOWN_NN = ROOT / "docs/specs/2026-12-15-meta-agent-tenant-notnull.down.sql"
PTT = "00000000-0000-4000-8000-000000000001"
TENANT_A = "00000000-0000-4000-8000-00000000000a"
TENANT_B = "00000000-0000-4000-8000-00000000000b"
_DOLLAR = re.compile(r"\$[A-Za-z0-9_]*\$")


def _split_sql(sql: str) -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    i = 0
    marker: str | None = None
    while i < len(sql):
        if marker is not None:
            if sql.startswith(marker, i):
                buf.append(marker)
                i += len(marker)
                marker = None
                continue
            buf.append(sql[i])
            i += 1
            continue
        match = _DOLLAR.match(sql, i)
        if match:
            marker = match.group(0)
            buf.append(marker)
            i += len(marker)
            continue
        if sql[i] == ";":
            text = "".join(buf).strip()
            if text:
                parts.append(text)
            buf = []
            i += 1
            continue
        buf.append(sql[i])
        i += 1
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


def _exec_file(cur: object, path: Path) -> None:
    for statement in _split_sql(path.read_text(encoding="utf-8")):
        body = "\n".join(
            line for line in statement.splitlines() if not line.strip().startswith("--")
        ).strip()
        if not body:
            continue
        cur.execute(statement)  # type: ignore[attr-defined]


class TestTenantPredicate(unittest.TestCase):
    def test_flag_off_adds_no_sql(self) -> None:
        with patch.dict(os.environ, {TENANT_RLS_FLAG: "0"}, clear=False):
            self.assertFalse(tenant_rls_enabled())
            with tenant_context(TENANT_A):
                self.assertEqual(app_tenant_predicate("tenant_id"), ("", []))

    def test_flag_on_uses_context_tenant(self) -> None:
        with patch.dict(os.environ, {TENANT_RLS_FLAG: "1"}, clear=False):
            with tenant_context(TENANT_A):
                clause, params = app_tenant_predicate("tenant_id")
            self.assertIn("tenant_id = %s::uuid", clause)
            self.assertEqual(params, [TENANT_A])
            self.assertEqual(app_tenant_predicate("tenant_id"), (" AND FALSE", []))

    def test_apply_connection_scope_sets_gucs(self) -> None:
        conn = MagicMock()
        cur = conn.cursor.return_value.__enter__.return_value
        with patch.dict(os.environ, {TENANT_RLS_FLAG: "1"}, clear=False):
            with tenant_context(TENANT_A):
                apply_connection_scope(conn)
        calls = [call.args for call in cur.execute.call_args_list]
        self.assertEqual(calls[0][1], ("on",))
        self.assertEqual(calls[1][1], (TENANT_A,))

    def test_bind_tenant_flag_off_keeps_sql(self) -> None:
        sql = "SELECT id FROM clients WHERE id = %s"
        with patch.dict(os.environ, {TENANT_RLS_FLAG: "0"}, clear=False):
            out, params = bind_tenant(sql, ["x"], ["tenant_id"])
        self.assertEqual(out, sql)
        self.assertEqual(params, ["x"])

    def test_bind_tenant_puts_session_before_limit(self) -> None:
        sql = "SELECT id FROM meta_alerts WHERE channel = 'meta' ORDER BY id LIMIT %s"
        with patch.dict(os.environ, {TENANT_RLS_FLAG: "1"}, clear=False):
            with tenant_context(TENANT_A):
                out, params = bind_tenant(sql, [5], ["tenant_id"])
        self.assertLess(out.index("tenant_id"), out.index("ORDER BY"))
        self.assertNotIn(TENANT_B, params)
        self.assertEqual(params, [TENANT_A, 5])


class TestTenantMigrationAndRls(unittest.TestCase):
    def test_down_scripts_reverse_not_null_and_columns(self) -> None:
        down = DOWN.read_text(encoding="utf-8")
        down_nn = DOWN_NN.read_text(encoding="utf-8")
        self.assertIn("DROP COLUMN IF EXISTS tenant_id", down)
        self.assertIn("DROP TABLE IF EXISTS tenants", down)
        self.assertIn("DROP NOT NULL", down_nn)
        self.assertNotIn("DROP TABLE", down_nn.upper())

    def test_up_down_up_and_cross_tenant_denial(self) -> None:
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL", "").strip()
        if not url:
            self.skipTest("PTT_META_TENANT_TEST_DATABASE_URL is not set")
        try:
            import psycopg2
        except ImportError:
            self.skipTest("psycopg2 is not installed")
        try:
            conn = psycopg2.connect(url, connect_timeout=3)
        except Exception as exc:
            self.skipTest(f"test database unavailable: {exc.__class__.__name__}")
        conn.autocommit = False
        try:
            with conn.cursor() as cur:
                _bootstrap(cur)
                client_id = str(uuid.uuid4())
                cur.execute("INSERT INTO clients (id) VALUES (%s::uuid)", (client_id,))
                cur.execute("SELECT set_config('app.default_tenant_id', %s, false)", (PTT,))
                _exec_file(cur, UP)
                for table in SCOPED_TABLES:
                    self.assertTrue(_has_column(cur, table, "tenant_id"), table)
                    cur.execute(
                        """
                        SELECT c.relrowsecurity, c.relforcerowsecurity, p.polname
                        FROM pg_class c
                        JOIN pg_namespace n ON n.oid = c.relnamespace
                        LEFT JOIN pg_policy p
                          ON p.polrelid = c.oid AND p.polname = %s
                        WHERE n.nspname = 'public' AND c.relname = %s
                        """,
                        (f"ptt_meta_tenant_{table}", table),
                    )
                    rls, force, policy = cur.fetchone()
                    self.assertTrue(rls, table)
                    self.assertTrue(force, table)
                    self.assertEqual(policy, f"ptt_meta_tenant_{table}")
                cur.execute("SELECT tenant_id::text FROM clients WHERE id = %s::uuid", (client_id,))
                self.assertEqual(cur.fetchone()[0], PTT)

                cur.execute(
                    "INSERT INTO tenants (id, name, status) VALUES (%s::uuid, 'Tenant A', 'active'), (%s::uuid, 'Tenant B', 'active')",
                    (TENANT_A, TENANT_B),
                )
                alert_a = str(uuid.uuid4())
                alert_b = str(uuid.uuid4())
                cur.execute(
                    "INSERT INTO meta_alerts (id, channel, tenant_id) VALUES (%s::uuid, 'meta', %s::uuid), (%s::uuid, 'meta', %s::uuid)",
                    (alert_a, TENANT_A, alert_b, TENANT_B),
                )

                cur.execute("SELECT set_config('app.meta_tenant_rls', 'off', false)")
                cur.execute("SELECT set_config('app.tenant_id', %s, false)", (TENANT_A,))
                cur.execute("SELECT id::text FROM meta_alerts WHERE channel = 'meta' ORDER BY id")
                visible_off = {row[0] for row in cur.fetchall()}
                self.assertEqual(visible_off, {alert_a, alert_b})

                cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', false)")
                cur.execute("SELECT id::text FROM meta_alerts WHERE channel = 'meta'")
                visible_on = {row[0] for row in cur.fetchall()}
                self.assertEqual(visible_on, {alert_a})

                cur.execute("SAVEPOINT deny_write")
                with self.assertRaises(psycopg2.Error):
                    cur.execute(
                        "INSERT INTO meta_alerts (id, channel, tenant_id) VALUES (%s::uuid, 'meta', %s::uuid)",
                        (str(uuid.uuid4()), TENANT_B),
                    )
                cur.execute("ROLLBACK TO SAVEPOINT deny_write")

                with patch.dict(os.environ, {TENANT_RLS_FLAG: "1"}, clear=False):
                    with tenant_context(TENANT_A):
                        apply_connection_scope(conn)
                        ids = set(job_list_meta_alert_ids(cur))
                        self.assertEqual(ids, {alert_a})
                        with self.assertRaises(TenantScopeDenied):
                            job_insert_meta_alert(cur, alert_id=str(uuid.uuid4()), tenant_id=TENANT_B)
                with patch.dict(os.environ, {TENANT_RLS_FLAG: "0"}, clear=False):
                    apply_connection_scope(conn)
                    self.assertEqual(set(job_list_meta_alert_ids(cur)), {alert_a, alert_b})

                _exec_file(cur, UP_NN)
                cur.execute("SAVEPOINT deny_null")
                with self.assertRaises(psycopg2.Error):
                    cur.execute("INSERT INTO clients (id) VALUES (%s::uuid)", (str(uuid.uuid4()),))
                cur.execute("ROLLBACK TO SAVEPOINT deny_null")

                _exec_file(cur, DOWN_NN)
                cur.execute("INSERT INTO clients (id, tenant_id) VALUES (%s::uuid, NULL)", (str(uuid.uuid4()),))

                _exec_file(cur, DOWN)
                self.assertFalse(_has_column(cur, "meta_alerts", "tenant_id"))
                cur.execute("SELECT to_regclass('public.tenants')")
                self.assertIsNone(cur.fetchone()[0])

                cur.execute("SELECT set_config('app.default_tenant_id', %s, false)", (PTT,))
                _exec_file(cur, UP)
                self.assertTrue(_has_column(cur, "meta_alerts", "tenant_id"))
                _exec_file(cur, UP_NN)
                cur.execute(
                    """
                    SELECT is_nullable FROM information_schema.columns
                    WHERE table_schema = 'public' AND table_name = 'meta_alerts' AND column_name = 'tenant_id'
                    """
                )
                self.assertEqual(cur.fetchone()[0], "NO")
        finally:
            conn.rollback()
            conn.close()


def _bootstrap(cur: object) -> None:
    statements = [
        "CREATE TABLE clients (id UUID PRIMARY KEY)",
        "CREATE TABLE client_channel_accounts (id UUID PRIMARY KEY, client_id UUID)",
        "CREATE TABLE daily_performance (id UUID PRIMARY KEY)",
        "CREATE TABLE meta_alerts (id UUID PRIMARY KEY, channel TEXT NOT NULL DEFAULT 'meta')",
        "CREATE TABLE campaign_write_requests (id UUID PRIMARY KEY)",
        "CREATE TABLE meta_report_schedules (id UUID PRIMARY KEY)",
    ]
    for statement in statements:
        cur.execute(statement)  # type: ignore[attr-defined]


def _has_column(cur: object, table: str, column: str) -> bool:
    cur.execute(  # type: ignore[attr-defined]
        """
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = %s AND column_name = %s
        """,
        (table, column),
    )
    return cur.fetchone() is not None


if __name__ == "__main__":
    unittest.main()
