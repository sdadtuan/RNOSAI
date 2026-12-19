"""GĐ3 D1: the three migrations (cr-core, risk-controls, workflow) and their downs.

The static part always runs. The Postgres part runs only against a throwaway database named in
PTT_META_GD3_D1_TEST_DATABASE_URL (database name must contain "test", port not 5432/5433) on which the
project migrations up to C24 are already applied and docs/qa/gd3-d1/seed-old-crs.sql is loaded. It applies
the D1 files, checks catalog, strict RLS and constraints, then runs up -> down -> up and leaves D1 applied.
"""
from __future__ import annotations

import os
import re
import unittest
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import urlparse

from ptt_meta import workflow_port

ROOT = Path(__file__).resolve().parents[1]
SPECS = ROOT / "docs" / "specs"
SNAPSHOT_SQL = ROOT / "docs" / "qa" / "gd3-d1" / "snapshot.sql"
SEED_SQL = ROOT / "docs" / "qa" / "gd3-d1" / "seed-old-crs.sql"
PARTS = ("cr-core", "risk-controls", "workflow")
VERSIONS = {"cr-core": "gd3-d1-cr-core", "risk-controls": "gd3-d1-risk-controls", "workflow": "gd3-d1-workflow"}
TABLES = {
    "cr-core": ("change_request_items", "change_request_approvals", "meta_change_verifications"),
    "risk-controls": ("meta_kill_switches", "meta_circuit_breakers"),
    "workflow": ("meta_workflow_jobs", "meta_workflow_state", "meta_workflow_timers"),
}
NEW_TABLES = tuple(t for part in PARTS for t in TABLES[part])
OLD_STATUSES = ("pending_approval", "approved", "rejected", "executed", "execution_failed", "withdrawn")
SPEC_STATUSES = (
    "DRAFT", "POLICY_CHECK", "REJECTED_BY_POLICY", "PENDING_APPROVAL", "APPROVED", "REJECTED", "EXPIRED",
    "CANCELLED", "SCHEDULED", "ON_HOLD", "QUEUED", "EXECUTING", "SUCCESS", "PARTIAL", "FAILED", "MONITORING",
    "VERIFIED", "ROLLED_BACK",
)
CWR_NEW_COLUMNS = (
    "object_level", "external_object_id", "action", "source", "playbook_run_id", "recommendation_id",
    "risk_level", "autonomy_level", "policy_version", "policy_evaluation_id", "idempotency_key",
    "precondition", "diff", "currency", "account_timezone", "execute_after", "expires_at", "undo_until",
    "parent_cr_id", "verification_status", "meta_response",
)
TENANT_A = "d1000000-0000-4000-8000-00000000000a"
TENANT_B = "d1000000-0000-4000-8000-00000000000b"
CLIENT_A = "d1000000-0000-4000-8000-0000000000ca"
CLIENT_B = "d1000000-0000-4000-8000-0000000000cb"
CR_A = "d1000000-0000-4000-8000-000000000001"
CR_B = "d1000000-0000-4000-8000-000000000004"
APP_ROLE = "gd3_d1_rls_app"
OLD_STATUS_CHECK = (
    "CHECK (((status)::text = ANY ((ARRAY['pending_approval'::character varying, 'approved'::character varying, "
    "'rejected'::character varying, 'executed'::character varying, 'execution_failed'::character varying, "
    "'withdrawn'::character varying])::text[])))"
)


def up_path(part: str) -> Path:
    return SPECS / f"2026-12-19-meta-agent-gd3-{part}.sql"


def down_path(part: str) -> Path:
    return SPECS / f"2026-12-19-meta-agent-gd3-{part}.down.sql"


def _create_table_body(sql: str, table: str) -> str:
    match = re.search(rf"CREATE TABLE IF NOT EXISTS {table} \((.*?)\n\);", sql, re.S)
    assert match, table
    return match.group(1)


def _sql_columns(statement: str) -> set[str]:
    return set(re.findall(r"\b([a-z_]+)\s*=", statement)) | set(
        re.findall(r"INSERT INTO \w+\s*\(([^)]*)\)", statement, re.S)[0].replace(" ", "").replace("\n", "").split(",")
        if "INSERT INTO" in statement else []
    )


class TestMigrationFiles(unittest.TestCase):
    def test_files_and_versions(self) -> None:
        for part in PARTS:
            up = up_path(part).read_text(encoding="utf-8")
            down = down_path(part).read_text(encoding="utf-8")
            version = VERSIONS[part]
            self.assertLessEqual(len(version), 32, "legacy schema_migrations.version is VARCHAR(32)")
            self.assertIn(f"VALUES ('{version}'", up)
            self.assertIn("ON CONFLICT (version) DO NOTHING", up)
            self.assertEqual(re.findall(r"DELETE FROM schema_migrations WHERE version = '([^']+)'", down), [version])

    def test_every_new_table_has_strict_rls_and_tenant_columns(self) -> None:
        for part in PARTS:
            up = up_path(part).read_text(encoding="utf-8")
            loop = re.search(r"FOREACH tbl IN ARRAY ARRAY\[([^\]]*)\]", up)
            self.assertIsNotNone(loop, part)
            self.assertEqual(set(re.findall(r"'(\w+)'", loop.group(1))), set(TABLES[part]))
            for snippet in ("ENABLE ROW LEVEL SECURITY", "FORCE ROW LEVEL SECURITY", "DROP POLICY IF EXISTS",
                            "'ptt_meta_tenant_' || tbl",
                            "USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)",
                            "WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)"):
                self.assertIn(snippet, up, part)
            self.assertNotIn("meta_tenant_rls", re.sub(r"--.*", "", up))
            for table in TABLES[part]:
                body = _create_table_body(up, table)
                self.assertIn("UUID PRIMARY KEY", body)
                self.assertRegex(body, r"tenant_id\s+UUID NOT NULL REFERENCES tenants \(id\)")
                self.assertRegex(body, r"created_at\s+TIMESTAMPTZ NOT NULL DEFAULT NOW\(\)")
                self.assertIn("UNIQUE (tenant_id, id)", body)

    def test_no_seed_rows_and_no_existing_policy_changes(self) -> None:
        for part in PARTS:
            up = re.sub(r"--.*", "", up_path(part).read_text(encoding="utf-8"))
            self.assertEqual(re.findall(r"INSERT INTO (\w+)", up), ["schema_migrations"])
            self.assertNotIn("meta_policies", up)
            self.assertEqual(re.findall(r"POLICY\s+(?:IF EXISTS\s+)?(%I|\w+)\s+ON\s+(%I|\w+)", up), [("%I", "%I")] * 2)

    def test_status_check_keeps_old_values_and_adds_spec_states(self) -> None:
        up = up_path("cr-core").read_text(encoding="utf-8")
        check = re.search(r"campaign_write_requests_status_check\s+CHECK \(status IN \((.*?)\)\);", up, re.S)
        self.assertIsNotNone(check)
        values = re.findall(r"'([^']+)'", check.group(1))
        self.assertEqual(sorted(values), sorted(OLD_STATUSES + SPEC_STATUSES))
        self.assertNotIn("change_type_check", up)
        self.assertNotIn("SET DEFAULT", up)
        down = down_path("cr-core").read_text(encoding="utf-8")
        self.assertIn("RAISE EXCEPTION 'gd3-d1-cr-core down refused", down)
        for column in CWR_NEW_COLUMNS:
            self.assertIn(f"ADD COLUMN IF NOT EXISTS {column} ", up)
            self.assertIn(f"DROP COLUMN IF EXISTS {column}", down)

    def test_workflow_columns_match_the_port_sql(self) -> None:
        up = up_path("workflow").read_text(encoding="utf-8")
        columns = {
            table: set(re.findall(r"^\s{4}([a-z_]+)\s", _create_table_body(up, table), re.M))
            for table in TABLES["workflow"]
        }
        jobs_sql = (workflow_port.REAP_DEAD_JOBS_SQL, workflow_port.CLAIM_JOB_SQL, workflow_port.ENQUEUE_JOB_SQL)
        for statement in jobs_sql:
            self.assertLessEqual(_sql_columns(statement) - {"id"}, columns["meta_workflow_jobs"], statement)
        self.assertLessEqual(_sql_columns(workflow_port.TRANSITION_SQL), columns["meta_workflow_state"])
        self.assertLessEqual({"status", "run_at", "id"}, columns["meta_workflow_timers"])
        self.assertIn("ON CONFLICT (tenant_id, idempotency_key)", workflow_port.ENQUEUE_JOB_SQL)
        self.assertIn("UNIQUE (tenant_id, idempotency_key)", _create_table_body(up, "meta_workflow_jobs"))
        self.assertNotIn("meta_workflow_steps", re.sub(r"--.*", "", up))


def _database_url() -> str | None:
    url = os.environ.get("PTT_META_GD3_D1_TEST_DATABASE_URL", "").strip()
    return url or None


def _require_safe_url() -> str:
    url = _database_url()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D1_TEST_DATABASE_URL is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433 (or no explicit port)")
    return url


def _connect(url: str, **kw: Any) -> Any:
    import psycopg2
    from psycopg2.extensions import make_dsn

    conn = psycopg2.connect(make_dsn(url, **kw) if kw else url, connect_timeout=3)
    conn.autocommit = True
    return conn


def _run(conn: Any, path: Path) -> None:
    with conn.cursor() as cur:
        cur.execute("BEGIN")
        try:
            cur.execute(path.read_text(encoding="utf-8"))
        except Exception:
            cur.execute("ROLLBACK")
            raise
        cur.execute("COMMIT")


def _up(conn: Any) -> None:
    for part in PARTS:
        _run(conn, up_path(part))


def _down(conn: Any) -> None:
    for part in reversed(PARTS):
        _run(conn, down_path(part))


def _snapshot(conn: Any) -> list[str]:
    lines: list[str] = []
    text = re.sub(r"--.*", "", SNAPSHOT_SQL.read_text(encoding="utf-8"))
    with conn.cursor() as cur:
        for statement in (s.strip() for s in text.split(";")):
            if statement:
                cur.execute(statement)
                lines.extend(row[0] for row in cur.fetchall())
    return lines


@contextmanager
def _rolled_back(conn: Any) -> Iterator[Any]:
    with conn.cursor() as cur:
        cur.execute("BEGIN")
        try:
            yield cur
        finally:
            cur.execute("ROLLBACK")


def _insert(cur: Any, table: str, row: dict[str, Any]) -> None:
    from psycopg2.extras import Json

    cols = ", ".join(row)
    marks = ", ".join(["%s"] * len(row))
    values = [Json(v) if isinstance(v, (dict, list)) else v for v in row.values()]
    cur.execute(f"INSERT INTO {table} ({cols}) VALUES ({marks})", values)


def _row(table: str, tenant: str, cr: str, n: int = 1) -> dict[str, Any]:
    now = datetime(2026, 12, 19, tzinfo=timezone.utc)
    rows: dict[str, dict[str, Any]] = {
        "change_request_items": {"cr_id": cr, "object_id": f"obj-{n}", "status": "pending"},
        "change_request_approvals": {"cr_id": cr, "approver_id": f"user-{n}", "role": "approver", "decision": "approve"},
        "meta_change_verifications": {"cr_id": cr, "checkpoint_hours": 24 * n},
        "meta_kill_switches": {"level": "K2", "scope_id": f"acct-{n}", "active": True},
        "meta_circuit_breakers": {"scope": "account", "scope_id": f"acct-{n}", "breaker_code": "CB-01"},
        "meta_workflow_jobs": {"workflow_id": f"wf-{n}", "job_type": "noop", "idempotency_key": f"job-{n}"},
        "meta_workflow_state": {"workflow_id": f"wf-{n}", "workflow_type": "cr", "state": "DRAFT"},
        "meta_workflow_timers": {"workflow_id": f"wf-{n}", "kind": "approval_sla", "run_at": now,
                                 "deadline_at": now + timedelta(hours=4), "idempotency_key": f"timer-{n}"},
    }
    return {"id": str(uuid.uuid4()), "tenant_id": tenant, **rows[table]}


def _cr(tenant: str, client: str, **extra: Any) -> dict[str, Any]:
    return {
        "id": str(uuid.uuid4()), "client_id": client, "tenant_id": tenant, "channel": "meta",
        "external_campaign_id": "cmp-x", "change_type": "daily_budget", "old_value": {"daily_budget": 1},
        "new_value": {"daily_budget": 2}, "submitted_by": "test", **extra,
    }


class _PostgresCase(unittest.TestCase):
    admin: Any

    @classmethod
    def setUpClass(cls) -> None:
        url = _require_safe_url()
        cls.url = url
        cls.admin = _connect(url)
        with cls.admin.cursor() as cur:
            for table in ("tenants", "clients", "campaign_write_requests", "meta_recommendations",
                          "meta_policy_evaluations", "meta_playbook_runs"):
                cur.execute("SELECT to_regclass(%s)", (f"public.{table}",))
                if cur.fetchone()[0] is None:
                    cls.admin.close()
                    raise unittest.SkipTest(f"{table} missing: apply the project migrations first")
        _run(cls.admin, SEED_SQL)
        _up(cls.admin)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.admin.close()


class TestD1OnPostgres(_PostgresCase):
    app: Any
    b_rows: dict[str, str]

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        import psycopg2.errors

        cls.errors = psycopg2.errors
        with cls.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            if cur.fetchone() is None:
                cur.execute(f"CREATE ROLE {APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {', '.join(NEW_TABLES)} TO {APP_ROLE}")
            cls.b_rows = {}
            for table in NEW_TABLES:
                row = _row(table, TENANT_B, CR_B, n=900)
                _insert(cur, table, row)
                cls.b_rows[table] = row["id"]
        cls.app = _connect(cls.url, user=APP_ROLE)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.app.close()
        with cls.admin.cursor() as cur:
            cur.execute("BEGIN")
            cur.execute("SET LOCAL session_replication_role = replica")
            for table, row_id in cls.b_rows.items():
                cur.execute(f"DELETE FROM {table} WHERE id = %s", (row_id,))
            cur.execute("COMMIT")
            cur.execute(f"REVOKE ALL ON {', '.join(NEW_TABLES)} FROM {APP_ROLE}")
        super().tearDownClass()

    def test_catalog(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                       (SELECT format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull
                        FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id'),
                       (SELECT string_agg(policyname, ',') FROM pg_policies p WHERE p.tablename = c.relname)
                FROM pg_class c WHERE c.relname = ANY(%s) AND c.relkind = 'r'
                """,
                (list(NEW_TABLES),),
            )
            rows = {r[0]: r[1:] for r in cur.fetchall()}
            self.assertEqual(set(rows), set(NEW_TABLES))
            for table, (rls, force, tenant, policies) in rows.items():
                self.assertEqual((rls, force, tenant, policies), (True, True, "uuid:true", f"ptt_meta_tenant_{table}"))
            cur.execute(
                "SELECT column_name FROM information_schema.columns WHERE table_name = 'campaign_write_requests'"
            )
            self.assertLessEqual(set(CWR_NEW_COLUMNS), {r[0] for r in cur.fetchall()})
            cur.execute(
                """SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
                   WHERE conrelid = 'campaign_write_requests'::regclass AND contype = 'f' AND conname LIKE 'cwr_gd3_%'"""
            )
            fks = dict(cur.fetchall())
            self.assertEqual(
                fks,
                {
                    "cwr_gd3_recommendation_fk": "FOREIGN KEY (tenant_id, recommendation_id) REFERENCES meta_recommendations(tenant_id, id)",
                    "cwr_gd3_playbook_run_fk": "FOREIGN KEY (tenant_id, playbook_run_id) REFERENCES meta_playbook_runs(tenant_id, id)",
                    "cwr_gd3_policy_evaluation_fk": "FOREIGN KEY (tenant_id, policy_evaluation_id) REFERENCES meta_policy_evaluations(tenant_id, id)",
                    "cwr_gd3_parent_cr_fk": "FOREIGN KEY (tenant_id, parent_cr_id) REFERENCES campaign_write_requests(tenant_id, id)",
                },
            )
            cur.execute(
                "SELECT indexname FROM pg_indexes WHERE indexname = ANY(%s)",
                (["idx_cwr_gd3_tenant_idempotency", "idx_cwr_gd3_tenant_object", "idx_meta_kill_switches_one_active",
                  "idx_meta_circuit_breakers_scope_code", "idx_meta_workflow_jobs_meta_call_key",
                  "idx_meta_workflow_jobs_claim", "idx_meta_workflow_jobs_tenant_claim", "idx_meta_workflow_timers_due"],),
            )
            self.assertEqual(len(cur.fetchall()), 8)
            cur.execute("SELECT tgname FROM pg_trigger WHERE tgrelid = 'change_request_approvals'::regclass AND NOT tgisinternal")
            self.assertEqual([r[0] for r in cur.fetchall()], ["ptt_meta_cr_approvals_block"])
            cur.execute("SELECT version FROM schema_migrations WHERE version LIKE 'gd3-d1-%%' ORDER BY 1")
            self.assertEqual([r[0] for r in cur.fetchall()], sorted(VERSIONS.values()))

    def test_old_rows_untouched(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT status FROM campaign_write_requests WHERE submitted_by = 'seed' AND object_level IS NULL "
                "AND idempotency_key IS NULL ORDER BY id"
            )
            self.assertEqual(tuple(r[0] for r in cur.fetchall()), OLD_STATUSES)

    def test_rls_blocks_other_tenant(self) -> None:
        for table in NEW_TABLES:
            b_id = self.b_rows[table]
            with self.subTest(table=table), _rolled_back(self.app) as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                cur.execute(f"SELECT COUNT(*) FROM {table} WHERE id = %s", (b_id,))
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute(f"UPDATE {table} SET created_at = created_at WHERE id = %s", (b_id,))
                self.assertEqual(cur.rowcount, 0)
                cur.execute(f"DELETE FROM {table} WHERE id = %s", (b_id,))
                self.assertEqual(cur.rowcount, 0)
                cur.execute("SAVEPOINT s")
                with self.assertRaises(self.errors.InsufficientPrivilege):
                    _insert(cur, table, _row(table, TENANT_B, CR_B, n=901))
                cur.execute("ROLLBACK TO SAVEPOINT s")
                _insert(cur, table, _row(table, TENANT_A, CR_A, n=902))
                cur.execute(f"SELECT COUNT(*) FROM {table}")
                self.assertEqual(cur.fetchone()[0], 1)
            with self.subTest(table=table, tenant="B"), _rolled_back(self.app) as cur:
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_B,))
                cur.execute(f"SELECT COUNT(*) FROM {table} WHERE id = %s", (b_id,))
                self.assertEqual(cur.fetchone()[0], 1)

    def test_rls_without_tenant_sees_and_writes_nothing(self) -> None:
        fresh = _connect(self.url, user=APP_ROLE)
        try:
            for setting in (None, ""):
                for table in NEW_TABLES:
                    with self.subTest(table=table, setting=setting), _rolled_back(fresh) as cur:
                        if setting is not None:
                            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (setting,))
                        cur.execute(f"SELECT COUNT(*) FROM {table}")
                        self.assertEqual(cur.fetchone()[0], 0)
                        cur.execute(f"UPDATE {table} SET created_at = created_at")
                        self.assertEqual(cur.rowcount, 0)
                        with self.assertRaises(self.errors.InsufficientPrivilege):
                            _insert(cur, table, _row(table, TENANT_A, CR_A, n=903))
        finally:
            fresh.close()

    def _expect(self, error: type[BaseException], table: str, row: dict[str, Any]) -> None:
        with _rolled_back(self.admin) as cur, self.assertRaises(error):
            _insert(cur, table, row)

    def test_workflow_constraints(self) -> None:
        e = self.errors
        self._expect(e.CheckViolation, "meta_workflow_jobs",
                     {**_row("meta_workflow_jobs", TENANT_A, CR_A), "writes_meta": True})
        for bad in ({"status": "queued"}, {"attempts": -1}, {"max_attempts": 0}):
            self._expect(e.CheckViolation, "meta_workflow_jobs", {**_row("meta_workflow_jobs", TENANT_A, CR_A), **bad})
        with _rolled_back(self.admin) as cur:
            _insert(cur, "meta_workflow_jobs", {**_row("meta_workflow_jobs", TENANT_A, CR_A), "idempotency_key": "same",
                                                "writes_meta": True, "meta_call_key": "call-1"})
            _insert(cur, "meta_workflow_jobs", {**_row("meta_workflow_jobs", TENANT_B, CR_B), "idempotency_key": "same",
                                                "writes_meta": True, "meta_call_key": "call-1"})
            for dup in ({"idempotency_key": "same"}, {"idempotency_key": "other", "meta_call_key": "call-1"}):
                cur.execute("SAVEPOINT s")
                with self.assertRaises(e.UniqueViolation):
                    _insert(cur, "meta_workflow_jobs", {**_row("meta_workflow_jobs", TENANT_A, CR_A), **dup})
                cur.execute("ROLLBACK TO SAVEPOINT s")
        now = datetime(2026, 12, 19, tzinfo=timezone.utc)
        self._expect(e.CheckViolation, "meta_workflow_timers",
                     {**_row("meta_workflow_timers", TENANT_A, CR_A), "run_at": now, "deadline_at": now - timedelta(seconds=1)})
        self._expect(e.CheckViolation, "meta_workflow_timers", {**_row("meta_workflow_timers", TENANT_A, CR_A), "status": "done"})
        with _rolled_back(self.admin) as cur:
            _insert(cur, "meta_workflow_state", _row("meta_workflow_state", TENANT_A, CR_A))
            cur.execute("SAVEPOINT s")
            with self.assertRaises(e.UniqueViolation):
                _insert(cur, "meta_workflow_state", _row("meta_workflow_state", TENANT_A, CR_A))
            cur.execute("ROLLBACK TO SAVEPOINT s")
            _insert(cur, "meta_workflow_state", _row("meta_workflow_state", TENANT_B, CR_B))

    def test_risk_control_constraints(self) -> None:
        e = self.errors
        self._expect(e.CheckViolation, "meta_kill_switches", {**_row("meta_kill_switches", TENANT_A, CR_A), "level": "K6"})
        self._expect(e.CheckViolation, "meta_circuit_breakers",
                     {**_row("meta_circuit_breakers", TENANT_A, CR_A), "breaker_code": "CB-12"})
        self._expect(e.CheckViolation, "meta_circuit_breakers", {**_row("meta_circuit_breakers", TENANT_A, CR_A), "state": "broken"})
        with _rolled_back(self.admin) as cur:
            _insert(cur, "meta_kill_switches", _row("meta_kill_switches", TENANT_A, CR_A))
            _insert(cur, "meta_kill_switches", {**_row("meta_kill_switches", TENANT_A, CR_A), "active": False})
            _insert(cur, "meta_kill_switches", {**_row("meta_kill_switches", TENANT_A, CR_A), "active": False})
            _insert(cur, "meta_kill_switches", {**_row("meta_kill_switches", TENANT_A, CR_A), "scope_id": None})
            cur.execute("SAVEPOINT s")
            with self.assertRaises(e.UniqueViolation):
                _insert(cur, "meta_kill_switches", _row("meta_kill_switches", TENANT_A, CR_A))
            cur.execute("ROLLBACK TO SAVEPOINT s")
            with self.assertRaises(e.UniqueViolation):
                _insert(cur, "meta_kill_switches", {**_row("meta_kill_switches", TENANT_A, CR_A), "scope_id": None})
        with _rolled_back(self.admin) as cur:
            _insert(cur, "meta_circuit_breakers", _row("meta_circuit_breakers", TENANT_A, CR_A))
            with self.assertRaises(e.UniqueViolation):
                _insert(cur, "meta_circuit_breakers", _row("meta_circuit_breakers", TENANT_A, CR_A))

    def test_change_request_constraints(self) -> None:
        e = self.errors
        for bad in ({"status": "bogus"}, {"risk_level": "R5"}, {"object_level": "page"}, {"source": "bot"},
                    {"autonomy_level": "L4"}, {"verification_status": "ok"}):
            with self.subTest(bad=bad):
                self._expect(e.CheckViolation, "campaign_write_requests", _cr(TENANT_A, CLIENT_A, **bad))
        with _rolled_back(self.admin) as cur:
            for status in OLD_STATUSES + SPEC_STATUSES:
                _insert(cur, "campaign_write_requests", _cr(TENANT_A, CLIENT_A, status=status))
            cur.execute("SELECT column_default FROM information_schema.columns "
                        "WHERE table_name = 'campaign_write_requests' AND column_name = 'status'")
            self.assertIn("pending_approval", cur.fetchone()[0])
            _insert(cur, "campaign_write_requests", _cr(TENANT_A, CLIENT_A, idempotency_key="cr-1"))
            _insert(cur, "campaign_write_requests", _cr(TENANT_B, CLIENT_B, idempotency_key="cr-1"))
            with self.assertRaises(e.UniqueViolation):
                _insert(cur, "campaign_write_requests", _cr(TENANT_A, CLIENT_A, idempotency_key="cr-1"))
        for fk in ({"recommendation_id": str(uuid.uuid4())}, {"playbook_run_id": str(uuid.uuid4())},
                   {"policy_evaluation_id": str(uuid.uuid4())}, {"parent_cr_id": CR_B}):
            with self.subTest(fk=fk):
                self._expect(e.ForeignKeyViolation, "campaign_write_requests", _cr(TENANT_A, CLIENT_A, **fk))
        with _rolled_back(self.admin) as cur:
            _insert(cur, "campaign_write_requests", _cr(TENANT_A, CLIENT_A, parent_cr_id=CR_A))

    def test_cr_child_tables(self) -> None:
        e = self.errors
        for table in TABLES["cr-core"]:
            with self.subTest(table=table):
                self._expect(e.ForeignKeyViolation, table, _row(table, TENANT_A, CR_B))
        self._expect(e.CheckViolation, "change_request_approvals",
                     {**_row("change_request_approvals", TENANT_A, CR_A), "decision": "maybe"})
        self._expect(e.CheckViolation, "meta_change_verifications",
                     {**_row("meta_change_verifications", TENANT_A, CR_A), "checkpoint_hours": 0})
        with _rolled_back(self.admin) as cur:
            _insert(cur, "meta_change_verifications", _row("meta_change_verifications", TENANT_A, CR_A))
            with self.assertRaises(e.UniqueViolation):
                _insert(cur, "meta_change_verifications", _row("meta_change_verifications", TENANT_A, CR_A))
        with _rolled_back(self.admin) as cur:
            approval = _row("change_request_approvals", TENANT_A, CR_A)
            _insert(cur, "change_request_approvals", approval)
            for statement in ("UPDATE change_request_approvals SET comment = 'x' WHERE id = %s",
                              "DELETE FROM change_request_approvals WHERE id = %s"):
                cur.execute("SAVEPOINT s")
                with self.assertRaisesRegex(e.RaiseException, "change_request_approvals_append_only"):
                    cur.execute(statement, (approval["id"],))
                cur.execute("ROLLBACK TO SAVEPOINT s")
            with self.assertRaises(e.UniqueViolation):
                _insert(cur, "change_request_approvals", _row("change_request_approvals", TENANT_A, CR_A))
        with _rolled_back(self.admin) as cur:
            cr = _cr(TENANT_A, CLIENT_A)
            _insert(cur, "campaign_write_requests", cr)
            _insert(cur, "change_request_items", _row("change_request_items", TENANT_A, cr["id"]))
            cur.execute("DELETE FROM campaign_write_requests WHERE id = %s", (cr["id"],))
            cur.execute("SELECT COUNT(*) FROM change_request_items WHERE cr_id = %s", (cr["id"],))
            self.assertEqual(cur.fetchone()[0], 0)

    def test_port_sql_runs_under_rls(self) -> None:
        from psycopg2.extras import Json

        with _rolled_back(self.app) as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
            params = {"tenant_id": TENANT_A, "workflow_id": "wf-port", "job_type": "noop", "payload": Json({}),
                      "idempotency_key": "port-1", "meta_call_key": None, "writes_meta": False,
                      "run_at": datetime(2026, 1, 1, tzinfo=timezone.utc), "max_attempts": 1}
            cur.execute(workflow_port.ENQUEUE_JOB_SQL, params)
            self.assertEqual(cur.rowcount, 1)
            cur.execute(workflow_port.ENQUEUE_JOB_SQL, params)
            self.assertEqual(cur.rowcount, 0)
            cur.execute(workflow_port.REAP_DEAD_JOBS_SQL)
            cur.execute(workflow_port.CLAIM_JOB_SQL, {"worker_id": "w1", "lease": timedelta(seconds=-1), "job_types": None})
            claimed = cur.fetchall()
            self.assertEqual(len(claimed), 1)
            cur.execute(workflow_port.REAP_DEAD_JOBS_SQL)
            self.assertEqual(cur.rowcount, 1)
            _insert(cur, "meta_workflow_state", {**_row("meta_workflow_state", TENANT_A, CR_A), "workflow_id": "wf-port"})
            cur.execute(workflow_port.TRANSITION_SQL,
                        {"tenant_id": TENANT_A, "workflow_id": "wf-port", "from_state": "DRAFT", "to_state": "POLICY_CHECK"})
            self.assertEqual(cur.rowcount, 1)
            cur.execute(workflow_port.TRANSITION_SQL,
                        {"tenant_id": TENANT_B, "workflow_id": "wf-900", "from_state": "DRAFT", "to_state": "POLICY_CHECK"})
            self.assertEqual(cur.rowcount, 0)
            cur.execute(workflow_port.DUE_TIMERS_SQL, {"limit": 10})
            self.assertEqual(cur.fetchall(), [])

    def test_cr_core_down_refuses_new_statuses(self) -> None:
        with _rolled_back(self.admin) as cur:
            _insert(cur, "campaign_write_requests", _cr(TENANT_A, CLIENT_A, status="DRAFT"))
            with self.assertRaisesRegex(self.errors.RaiseException, "gd3-d1-cr-core down refused"):
                cur.execute(down_path("cr-core").read_text(encoding="utf-8"))


class TestD1UpDownUp(_PostgresCase):
    def test_up_down_up_and_idempotent(self) -> None:
        up_1 = _snapshot(self.admin)
        _down(self.admin)
        down_1 = _snapshot(self.admin)
        joined = "\n".join(down_1)
        for table in NEW_TABLES:
            self.assertNotIn(f"table|{table}|", joined)
        for column in CWR_NEW_COLUMNS:
            self.assertNotIn(f"column|campaign_write_requests|{column}|", joined)
        self.assertNotIn("cwr_gd3_", joined)
        self.assertNotIn("campaign_write_requests_tenant_id_id_key", joined)
        self.assertNotIn("ptt_meta_cr_approvals", joined)
        self.assertNotIn("migration|gd3-d1-", joined)
        self.assertIn(f"constraint|campaign_write_requests|campaign_write_requests_status_check|{OLD_STATUS_CHECK}", down_1)
        _up(self.admin)
        self.assertEqual(_snapshot(self.admin), up_1)
        _up(self.admin)
        self.assertEqual(_snapshot(self.admin), up_1)
        _down(self.admin)
        self.assertEqual(_snapshot(self.admin), down_1)
        _up(self.admin)
        self.assertEqual(_snapshot(self.admin), up_1)


if __name__ == "__main__":
    unittest.main()
