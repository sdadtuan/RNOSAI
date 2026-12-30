"""Read-only Content/GĐ4 migration preflight. Throwaway Postgres only."""
from __future__ import annotations

import os
import unittest
from pathlib import Path
from urllib.parse import urlparse

from scripts.check_content_migration_preflight import extract_version, main
from tests.test_meta_agent_gd3_d3_db import _connect

ROOT = Path(__file__).resolve().parents[1]
URL_ENV = "PTT_META_CONTENT_2B_TEST_DATABASE_URL"


def _require_safe_url() -> str:
    url = os.environ.get(URL_ENV, "").strip()
    if not url:
        raise unittest.SkipTest(f"{URL_ENV} is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433")
    return url


class TestExtractVersions(unittest.TestCase):
    def test_content_and_gd4_versions_extract_and_e10_is_longest(self) -> None:
        files = {
            "content-gd1-schema": ROOT / "docs/specs/2026-12-22-meta-agent-content-gd1-schema.sql",
            "content-e10-insights-boost": ROOT / "docs/specs/2026-12-30-meta-agent-content-e10-insights-boost.sql",
            "gd4-4a-crm-attr": ROOT / "docs/specs/2027-01-02-meta-agent-gd4-4a-crm-attribution.sql",
            "gd4-4b-cpql-rev": ROOT / "docs/specs/2027-01-03-meta-agent-gd4-4b-cpql-revenue.sql",
        }
        lengths = []
        for expected, path in files.items():
            got = extract_version(path)
            self.assertEqual(got, expected)
            lengths.append(len(got or ""))
        self.assertEqual(max(lengths), len("content-e10-insights-boost"))
        self.assertEqual(len("content-e10-insights-boost"), 26)


class TestPreflightDb(unittest.TestCase):
    url: str
    admin: object

    @classmethod
    def setUpClass(cls) -> None:
        cls.url = _require_safe_url()
        cls.admin = _connect(cls.url)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.admin.close()

    def _column(self) -> tuple[str, int | None]:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT data_type, character_maximum_length
                FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = 'schema_migrations' AND column_name = 'version'
                """
            )
            row = cur.fetchone()
            return str(row[0]), row[1]

    def test_varchar_64_and_text_are_accepted_in_pre_mode(self) -> None:
        kind, length = self._column()
        self.assertIn(kind, {"character varying", "text"})
        if kind == "character varying":
            self.assertIn(length, {64, None})
        code = main(["--dsn", self.url, "--group", "content", "--mode", "pre"])
        self.assertEqual(code, 0)
        with self.admin.cursor() as cur:
            cur.execute("ALTER TABLE schema_migrations ALTER COLUMN version TYPE TEXT")
        try:
            kind, _length = self._column()
            self.assertEqual(kind, "text")
            text_code = main(["--dsn", self.url, "--group", "content", "--mode", "pre"])
            self.assertEqual(text_code, 0)
        finally:
            with self.admin.cursor() as cur:
                cur.execute("ALTER TABLE schema_migrations ALTER COLUMN version TYPE VARCHAR(64)")

    def test_varchar_32_reports_when_a_scanned_version_is_too_long(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("CREATE TABLE schema_migrations_2b_bak AS TABLE schema_migrations")
            cur.execute("DELETE FROM schema_migrations WHERE length(version) > 32")
            cur.execute("ALTER TABLE schema_migrations ALTER COLUMN version TYPE VARCHAR(32)")
        try:
            code = main(["--dsn", self.url, "--group", "all", "--mode", "pre", "--scan-baseline"])
            self.assertEqual(code, 1)
        finally:
            with self.admin.cursor() as cur:
                cur.execute("ALTER TABLE schema_migrations ALTER COLUMN version TYPE VARCHAR(64)")
                cur.execute("DELETE FROM schema_migrations")
                cur.execute("INSERT INTO schema_migrations SELECT * FROM schema_migrations_2b_bak")
                cur.execute("DROP TABLE schema_migrations_2b_bak")

    def test_missing_table_fails(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("ALTER TABLE schema_migrations RENAME TO schema_migrations_bak_2b")
        try:
            code = main(["--dsn", self.url, "--group", "content", "--mode", "pre"])
            self.assertEqual(code, 1)
        finally:
            with self.admin.cursor() as cur:
                cur.execute("ALTER TABLE schema_migrations_bak_2b RENAME TO schema_migrations")

    def test_missing_prerequisite_fails_in_pre_mode(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM schema_migrations WHERE version = 'b15-brand-kb'")
        try:
            code = main(["--dsn", self.url, "--group", "content", "--mode", "pre"])
            self.assertEqual(code, 1)
        finally:
            with self.admin.cursor() as cur:
                cur.execute(
                    "INSERT INTO schema_migrations (version, description) VALUES ('b15-brand-kb', 'restore') "
                    "ON CONFLICT DO NOTHING"
                )

    def _core_url(self) -> str:
        parsed = urlparse(self.url)
        user = parsed.username or "postgres"
        host = parsed.hostname or "127.0.0.1"
        return f"postgresql://{user}@{host}:{parsed.port}/rnosai_c2b_pre_core_test"

    def test_pre_mode_passes_when_baseline_ready_and_group_not_applied(self) -> None:
        core = _connect(self._core_url())
        try:
            with core.cursor() as cur:
                cur.execute(
                    "SELECT count(*) FROM schema_migrations WHERE version LIKE 'content-%' OR version LIKE 'gd4-%'"
                )
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute(
                    """
                    SELECT count(*) FROM schema_migrations
                    WHERE version IN ('b3-tenant-notnull', 'b4-tenant-rbac', 'b15-brand-kb', 'b16-sac', 'c18-utm')
                    """
                )
                self.assertEqual(cur.fetchone()[0], 5)
        finally:
            core.close()
        code = main(["--dsn", self._core_url(), "--group", "all", "--mode", "pre"])
        self.assertEqual(code, 0)

    def test_pre_mode_fails_when_baseline_prerequisite_missing_and_group_not_applied(self) -> None:
        core_url = self._core_url()
        core = _connect(core_url)
        try:
            with core.cursor() as cur:
                cur.execute("DELETE FROM schema_migrations WHERE version = 'b15-brand-kb'")
            code = main(["--dsn", core_url, "--group", "all", "--mode", "pre"])
            self.assertEqual(code, 1)
        finally:
            with core.cursor() as cur:
                cur.execute(
                    "INSERT INTO schema_migrations (version, description) VALUES ('b15-brand-kb', 'restore') "
                    "ON CONFLICT DO NOTHING"
                )
            core.close()

    def test_pre_mode_fails_when_applied_migration_is_missing_prerequisite(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM schema_migrations WHERE version = 'content-gd1-schema'")
        try:
            code = main(["--dsn", self.url, "--group", "content", "--mode", "pre"])
            self.assertEqual(code, 1)
        finally:
            with self.admin.cursor() as cur:
                cur.execute(
                    "INSERT INTO schema_migrations (version, description) VALUES "
                    "('content-gd1-schema', 'restore') ON CONFLICT DO NOTHING"
                )

    def test_missing_execute_fails_in_post_mode(self) -> None:
        role = "content_2b_noexec"
        with self.admin.cursor() as cur:
            cur.execute("SELECT to_regclass('public.content_items')")
            if cur.fetchone()[0] is None:
                raise unittest.SkipTest("content schema is not on this database")
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,))
            if cur.fetchone():
                cur.execute(f"DROP OWNED BY {role}")
                cur.execute(f"DROP ROLE {role}")
            cur.execute(f"CREATE ROLE {role} NOSUPERUSER NOBYPASSRLS NOLOGIN")
            cur.execute("REVOKE ALL ON FUNCTION public.ptt_meta_k0_active() FROM PUBLIC")
            cur.execute(f"REVOKE ALL ON FUNCTION public.ptt_meta_k0_active() FROM {role}")
        try:
            code = main(["--dsn", self.url, "--group", "content", "--mode", "post", "--app-role", role])
            self.assertEqual(code, 1)
        finally:
            with self.admin.cursor() as cur:
                cur.execute(f"DROP OWNED BY {role}")
                cur.execute(f"DROP ROLE {role}")

    def test_post_mode_missing_force_rls_and_execute_fail(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("SELECT to_regclass('public.content_items')")
            if cur.fetchone()[0] is None:
                raise unittest.SkipTest("content schema is not on this database")
            cur.execute("ALTER TABLE content_items NO FORCE ROW LEVEL SECURITY")
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = 'content_2b_force'")
            if cur.fetchone():
                cur.execute("DROP OWNED BY content_2b_force")
                cur.execute("DROP ROLE content_2b_force")
            cur.execute("CREATE ROLE content_2b_force NOSUPERUSER NOBYPASSRLS NOLOGIN")
        try:
            code = main(["--dsn", self.url, "--group", "content", "--mode", "post", "--app-role", "content_2b_force"])
            self.assertEqual(code, 1)
        finally:
            with self.admin.cursor() as cur:
                cur.execute("ALTER TABLE content_items FORCE ROW LEVEL SECURITY")
                cur.execute("DROP OWNED BY content_2b_force")
                cur.execute("DROP ROLE IF EXISTS content_2b_force")

    def test_readonly_role_cannot_write_and_script_does_not_write(self) -> None:
        role = "content_2b_ro"
        with self.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,))
            if cur.fetchone():
                cur.execute(f"DROP OWNED BY {role}")
                cur.execute(f"DROP ROLE {role}")
            cur.execute(f"CREATE ROLE {role} LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT CONNECT ON DATABASE {urlparse(self.url).path.lstrip('/')} TO {role}")
            cur.execute(f"GRANT USAGE ON SCHEMA public TO {role}")
            cur.execute(f"GRANT SELECT ON schema_migrations TO {role}")
            cur.execute(f"GRANT SELECT ON clients TO {role}")
            cur.execute("SELECT count(*) FROM schema_migrations")
            before = cur.fetchone()[0]
        parsed = urlparse(self.url)
        ro_dsn = f"postgresql://{role}@{parsed.hostname}:{parsed.port}{parsed.path}"
        code = main(["--dsn", ro_dsn, "--group", "content", "--mode", "pre"])
        self.assertEqual(code, 0)
        with self.admin.cursor() as cur:
            cur.execute("SELECT count(*) FROM schema_migrations")
            self.assertEqual(cur.fetchone()[0], before)
        ro = _connect(ro_dsn)
        try:
            with self.assertRaises(Exception):
                with ro.cursor() as cur:
                    cur.execute("INSERT INTO schema_migrations (version, description) VALUES ('nope-2b', 'x')")
        finally:
            ro.close()
            with self.admin.cursor() as cur:
                cur.execute(f"DROP OWNED BY {role}")
                cur.execute(f"DROP ROLE {role}")
