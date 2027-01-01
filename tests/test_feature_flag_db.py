"""Feature-flag migration on throwaway Postgres 17. Name contains test; port is not 5432/5433."""
from __future__ import annotations

import os
import subprocess
import unittest
import uuid
from pathlib import Path
from urllib.parse import urlparse

from tests.meta_agent_net_guard import block_outbound_network

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2027-01-04-meta-agent-feature-flags.sql"
DOWN = ROOT / "docs" / "specs" / "2027-01-04-meta-agent-feature-flags.down.sql"
PSQL = os.environ.get("PSQL", "/opt/homebrew/opt/postgresql@17/bin/psql")
TENANT_A = "00000000-0000-4000-8000-0000000000a1"
TENANT_B = "00000000-0000-4000-8000-0000000000b2"


def _url() -> str:
    url = os.environ.get("PTT_FEATURE_FLAGS_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_FEATURE_FLAGS_TEST_DATABASE_URL unset")
    parsed = urlparse(url)
    if parsed.port in (5432, 5433, None):
        raise unittest.SkipTest("refusing default postgres ports")
    if "test" not in (parsed.path or ""):
        raise unittest.SkipTest("database name must contain test")
    return url


def _psql(url: str, sql: str | None = None, file: Path | None = None) -> None:
    cmd = [PSQL, url, "-v", "ON_ERROR_STOP=1"]
    if file is not None:
        cmd.extend(["-f", str(file)])
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL)
        return
    subprocess.run(cmd + ["-c", sql or ""], check=True, stdout=subprocess.DEVNULL)


class FeatureFlagDbTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        block_outbound_network()
        cls.url = _url()
        _psql(
            cls.url,
            """
            CREATE TABLE IF NOT EXISTS tenants (id UUID PRIMARY KEY, name TEXT);
            CREATE TABLE IF NOT EXISTS schema_migrations (version VARCHAR(64) PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT now(), description TEXT);
            """,
        )
        _psql(cls.url, file=UP)
        _psql(cls.url, file=DOWN)
        _psql(cls.url, file=UP)
        _psql(
            cls.url,
            f"""
            INSERT INTO tenants (id, name) VALUES ('{TENANT_A}', 'A'), ('{TENANT_B}', 'B') ON CONFLICT DO NOTHING;
            DO $$ BEGIN
              IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'flag_admin_test_app') THEN
                CREATE ROLE flag_admin_test_app NOSUPERUSER NOBYPASSRLS LOGIN PASSWORD 'test';
              END IF;
            END $$;
            GRANT SELECT, INSERT, UPDATE ON feature_flag_states TO flag_admin_test_app;
            GRANT SELECT, INSERT ON feature_flag_audit_log TO flag_admin_test_app;
            GRANT SELECT ON tenants TO flag_admin_test_app;
            """,
        )

    def test_force_rls_and_no_enabled_seed(self) -> None:
        out = subprocess.check_output(
            [PSQL, self.url, "-tA", "-c",
             "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('feature_flag_states','feature_flag_audit_log') ORDER BY 1"],
            text=True,
        )
        self.assertIn("feature_flag_audit_log|t|t", out)
        self.assertIn("feature_flag_states|t|t", out)
        count = subprocess.check_output(
            [PSQL, self.url, "-tA", "-c", "SELECT count(*) FROM feature_flag_states WHERE enabled"],
            text=True,
        ).strip()
        self.assertEqual(count, "0")
        version = subprocess.check_output(
            [PSQL, self.url, "-tA", "-c", "SELECT version FROM schema_migrations WHERE version = 'meta-feature-flags'"],
            text=True,
        ).strip()
        self.assertEqual(version, "meta-feature-flags")

    def test_tenant_isolation_and_reason_constraint(self) -> None:
        parsed = urlparse(self.url)
        app = f"postgresql://flag_admin_test_app:test@{parsed.hostname}:{parsed.port}{parsed.path}"
        _psql(
            self.url,
            f"""
            SET app.tenant_id = '{TENANT_A}';
            INSERT INTO feature_flag_states (tenant_id, flag_name, enabled, last_reason)
            VALUES ('{TENANT_A}', 'PTT_META_AGENT_CONTENT_PLANNING_ENABLED', false, 'seed-off');
            """,
        )
        visible = subprocess.check_output(
            [PSQL, app, "-tA", "-c", f"SET app.tenant_id = '{TENANT_B}'; SELECT count(*) FROM feature_flag_states;"],
            text=True,
        ).strip().splitlines()[-1]
        self.assertEqual(visible, "0")
        own = subprocess.check_output(
            [PSQL, app, "-tA", "-c", f"SET app.tenant_id = '{TENANT_A}'; SELECT count(*) FROM feature_flag_states;"],
            text=True,
        ).strip().splitlines()[-1]
        self.assertEqual(own, "1")
        bad = subprocess.run(
            [PSQL, self.url, "-v", "ON_ERROR_STOP=1", "-c",
             f"INSERT INTO feature_flag_audit_log (tenant_id, flag_name, action, actor_user_id, reason) VALUES ('{TENANT_A}', 'X', 'toggle', 'u', 'no')"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.assertNotEqual(bad.returncode, 0)

    def test_flag_reader_restores_caller_tenant(self) -> None:
        try:
            import psycopg2
        except ImportError:
            self.skipTest("psycopg2 missing")
        from ptt_meta.feature_flag_runtime import pg_flag_reader

        conn = psycopg2.connect(self.url)
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, false)", (TENANT_B,))
                pg_flag_reader(conn)(TENANT_A, "PTT_META_AGENT_CONTENT_PLANNING_ENABLED")
                cur.execute("SELECT current_setting('app.tenant_id', true)")
                self.assertEqual(cur.fetchone()[0], TENANT_B)
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
