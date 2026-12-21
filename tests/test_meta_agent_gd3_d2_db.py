"""GĐ3 D2 on Postgres: migration gd3-d2-cr-workflow, the Python ChangeRequest repository, the Postgres
WorkflowPort adapter and the per-tenant worker pass.

The static part always runs. The Postgres part runs only against a throwaway database named in
PTT_META_GD3_D2_TEST_DATABASE_URL (database name must contain "test", port not 5432/5433) with the
project migrations, the three D1 migrations and docs/qa/gd3-d1/seed-old-crs.sql applied. setUpClass runs
D2 down -> up -> up -> down -> up and compares snapshots, then leaves D2 applied. Repository, adapter and
worker calls connect as a NOSUPERUSER NOBYPASSRLS role, so strict RLS is in force.
Rows a run commits use fresh ids and keys (meta_workflow_steps is append-only), so runs can repeat.
"""
from __future__ import annotations

import os
import re
import threading
import time
import unittest
import uuid
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlparse

from ptt_meta import change_requests as crmod
from ptt_meta import workflow_port
from ptt_meta.change_requests import (
    FLAG,
    ChangeItem,
    IdempotencyConflictError,
    ObjectLockedError,
    PostgresChangeRequestRepository,
    create_change_request,
    transition_change_request,
)
from ptt_meta.workflow_port import PostgresWorkflowAdapter, WorkflowConflict, WorkflowError, WorkflowIdempotencyConflict
from ptt_meta.workflow_worker import run_worker_pass_per_tenant

ROOT = Path(__file__).resolve().parents[1]
SPECS = ROOT / "docs" / "specs"
UP = SPECS / "2026-12-19-meta-agent-gd3-d2-cr-workflow.sql"
DOWN = SPECS / "2026-12-19-meta-agent-gd3-d2-cr-workflow.down.sql"
SNAPSHOT_SQL = ROOT / "docs" / "qa" / "gd3-d1" / "snapshot.sql"
SEED_SQL = ROOT / "docs" / "qa" / "gd3-d1" / "seed-old-crs.sql"
VERSION = "gd3-d2-cr-workflow"
D1_VERSIONS = ("gd3-d1-cr-core", "gd3-d1-risk-controls", "gd3-d1-workflow")
NEW_TABLES = ("meta_workflow_steps", "meta_cr_object_locks")
TENANT_A = "d1000000-0000-4000-8000-00000000000a"
TENANT_B = "d1000000-0000-4000-8000-00000000000b"
CLIENT_A = "d1000000-0000-4000-8000-0000000000ca"
CLIENT_B = "d1000000-0000-4000-8000-0000000000cb"
APP_ROLE = "gd3_d2_rls_app"
APP_TABLES = (
    "campaign_write_requests", "change_request_items", "meta_cr_object_locks", "meta_workflow_state",
    "meta_workflow_steps", "meta_workflow_jobs", "meta_workflow_timers",
)
ON = {FLAG: "1"}
SEED_ROWS_SQL = "SELECT row_to_json(c)::text FROM campaign_write_requests c WHERE submitted_by = 'seed' ORDER BY id"


def _strip(sql: str) -> str:
    return re.sub(r"--.*", "", sql)


class TestD2MigrationFiles(unittest.TestCase):
    def test_version_and_prerequisites(self) -> None:
        up, down = UP.read_text(encoding="utf-8"), DOWN.read_text(encoding="utf-8")
        self.assertLessEqual(len(VERSION), 32, "legacy schema_migrations.version is VARCHAR(32)")
        self.assertIn(f"VALUES ('{VERSION}'", up)
        self.assertIn("ON CONFLICT (version) DO NOTHING", up)
        self.assertEqual(re.findall(r"DELETE FROM schema_migrations WHERE version = '([^']+)'", down), [VERSION])
        for version in D1_VERSIONS:
            self.assertIn(version, up)

    def test_strict_rls_on_both_new_tables(self) -> None:
        up = UP.read_text(encoding="utf-8")
        loop = re.search(r"FOREACH tbl IN ARRAY ARRAY\[([^\]]*)\]", up)
        self.assertIsNotNone(loop)
        self.assertEqual(set(re.findall(r"'(\w+)'", loop.group(1))), set(NEW_TABLES))
        for snippet in ("ENABLE ROW LEVEL SECURITY", "FORCE ROW LEVEL SECURITY",
                        "USING (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)",
                        "WITH CHECK (tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid)"):
            self.assertIn(snippet, up)
        self.assertNotIn("BYPASSRLS", _strip(up))
        self.assertNotIn("SECURITY DEFINER", _strip(up), "ptt_meta_k0_active() belongs to D3")

    def test_d1_files_untouched_and_no_seed(self) -> None:
        up = _strip(UP.read_text(encoding="utf-8"))
        self.assertEqual(re.findall(r"INSERT INTO (\w+)", up), ["schema_migrations"])
        self.assertIn("btrim(meta_call_key) <> ''", up)

    def test_port_sql_columns_exist_in_the_migration(self) -> None:
        up = UP.read_text(encoding="utf-8")
        steps = re.search(r"CREATE TABLE IF NOT EXISTS meta_workflow_steps \((.*?)\n\);", up, re.S).group(1)
        columns = set(re.findall(r"^\s{4}([a-z_]+)\s", steps, re.M))
        insert = re.search(r"\(([^)]*)\)", workflow_port.INSERT_STEP_SQL).group(1)
        self.assertLessEqual({c.strip() for c in insert.split(",")}, columns)
        locks = re.search(r"CREATE TABLE IF NOT EXISTS meta_cr_object_locks \((.*?)\n\);", up, re.S).group(1)
        self.assertLessEqual({"tenant_id", "object_level", "object_id", "cr_id"},
                             set(re.findall(r"^\s{4}([a-z_]+)\s", locks, re.M)))


def _require_safe_url() -> str:
    url = os.environ.get("PTT_META_GD3_D2_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D2_TEST_DATABASE_URL is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433 (or no explicit port)")
    return url


def _connect(url: str, *, autocommit: bool = True, **kw: Any) -> Any:
    import psycopg2
    from psycopg2.extensions import make_dsn

    conn = psycopg2.connect(make_dsn(url, **kw) if kw else url, connect_timeout=3)
    conn.autocommit = autocommit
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


def _snapshot(conn: Any) -> list[str]:
    lines: list[str] = []
    with conn.cursor() as cur:
        for statement in (s.strip() for s in _strip(SNAPSHOT_SQL.read_text(encoding="utf-8")).split(";")):
            if statement:
                cur.execute(statement)
                lines.extend(row[0] for row in cur.fetchall())
    return lines


class GatedConnection:
    """A real connection whose commit waits for `gate`, so a test can hold a transaction open."""

    def __init__(self, conn: Any, gate: threading.Event, reached: threading.Event) -> None:
        self._conn, self._gate, self._reached = conn, gate, reached

    def cursor(self) -> Any:
        return self._conn.cursor()

    def commit(self) -> None:
        self._reached.set()
        self._gate.wait(10)
        self._conn.commit()

    def rollback(self) -> None:
        self._reached.set()
        self._conn.rollback()

    def close(self) -> None:
        self._conn.close()


class _D2Case(unittest.TestCase):
    url: str
    admin: Any
    snapshots: dict[str, list[str]]

    @classmethod
    def setUpClass(cls) -> None:
        cls.url = _require_safe_url()
        cls.admin = _connect(cls.url)
        import psycopg2.errors

        cls.errors = psycopg2.errors
        with cls.admin.cursor() as cur:
            cur.execute("SELECT to_regclass('public.schema_migrations') IS NOT NULL")
            if not cur.fetchone()[0]:
                cls.admin.close()
                raise unittest.SkipTest("apply the project migrations first")
            cur.execute("SELECT version FROM schema_migrations WHERE version = ANY(%s)", (list(D1_VERSIONS),))
            if len(cur.fetchall()) != 3:
                cls.admin.close()
                raise unittest.SkipTest("apply the three D1 migrations first")
        _run(cls.admin, SEED_SQL)
        cls.seed_rows = {"before": cls._seed_rows()}
        _run(cls.admin, DOWN)
        cls.snapshots = {"down0": _snapshot(cls.admin)}
        _run(cls.admin, UP)
        cls.snapshots["up1"] = _snapshot(cls.admin)
        _run(cls.admin, UP)
        cls.snapshots["up2"] = _snapshot(cls.admin)
        _run(cls.admin, DOWN)
        cls.snapshots["down1"] = _snapshot(cls.admin)
        _run(cls.admin, UP)
        cls.seed_rows["after"] = cls._seed_rows()
        with cls.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP_ROLE,))
            if cur.fetchone() is None:
                cur.execute(f"CREATE ROLE {APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {', '.join(APP_TABLES)} TO {APP_ROLE}")
            cur.execute(f"GRANT SELECT ON tenants TO {APP_ROLE}")
        cls.run_id = uuid.uuid4().hex[:10]

    @classmethod
    def _seed_rows(cls) -> list[str]:
        with cls.admin.cursor() as cur:
            cur.execute(SEED_ROWS_SQL)
            return [row[0] for row in cur.fetchall()]

    @classmethod
    def tearDownClass(cls) -> None:
        with cls.admin.cursor() as cur:
            cur.execute(f"REVOKE ALL ON {', '.join(APP_TABLES)}, tenants FROM {APP_ROLE}")
        cls.admin.close()

    def app_connect(self) -> Callable[[], Any]:
        return lambda: _connect(self.url, autocommit=False, user=APP_ROLE)

    def key(self, name: str) -> str:
        return f"d2-{self.run_id}-{name}"

    def admin_count(self, sql: str, *params: Any) -> int:
        with self.admin.cursor() as cur:
            cur.execute(sql, params)
            return int(cur.fetchone()[0])


class TestD2Migration(_D2Case):
    def test_up_down_up_snapshots(self) -> None:
        s = self.snapshots
        self.assertEqual(s["down0"], s["down1"], "down must restore the post-D1 schema exactly")
        self.assertEqual(s["up1"], s["up2"], "a second up must change nothing")
        added = sorted(set(s["up1"]) - set(s["down0"]))
        self.assertTrue(any(line.startswith("table|meta_workflow_steps|rls=true|force=true") for line in added))
        self.assertTrue(any(line.startswith("table|meta_cr_object_locks|rls=true|force=true") for line in added))
        self.assertIn(f"migration|{VERSION}", added)
        removed = sorted(set(s["down0"]) - set(s["up1"]))
        self.assertEqual(
            [line for line in removed if not line.startswith("rows|")],
            ["constraint|meta_workflow_jobs|meta_workflow_jobs_check|CHECK (((NOT writes_meta) OR (meta_call_key IS NOT NULL)))"],
        )

    def test_old_cr_rows_unchanged_byte_for_byte(self) -> None:
        self.assertEqual(len(self.seed_rows["before"]), 6)
        self.assertEqual(self.seed_rows["before"], self.seed_rows["after"])

    def test_catalog(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                          (SELECT string_agg(policyname, ',') FROM pg_policies p WHERE p.tablename = c.relname)
                   FROM pg_class c WHERE c.relname = ANY(%s) AND c.relkind = 'r' ORDER BY 1""",
                (list(NEW_TABLES),),
            )
            self.assertEqual(cur.fetchall(), [
                ("meta_cr_object_locks", True, True, "ptt_meta_tenant_meta_cr_object_locks"),
                ("meta_workflow_steps", True, True, "ptt_meta_tenant_meta_workflow_steps"),
            ])
            cur.execute("""SELECT tgrelid::regclass::text, tgname FROM pg_trigger
                           WHERE NOT tgisinternal AND tgrelid::regclass::text = ANY(%s) ORDER BY 1, 2""",
                        (["meta_workflow_steps", "change_request_approvals"],))
            self.assertEqual(cur.fetchall(), [
                ("change_request_approvals", "ptt_meta_cr_approvals_block"),
                ("change_request_approvals", "ptt_meta_cr_approvals_block_truncate"),
                ("meta_workflow_steps", "ptt_meta_workflow_steps_block"),
                ("meta_workflow_steps", "ptt_meta_workflow_steps_block_truncate"),
            ])
            cur.execute("""SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
                           WHERE conrelid = 'meta_workflow_jobs'::regclass AND pg_get_constraintdef(oid) LIKE '%%meta_call_key%%'""")
            self.assertEqual(cur.fetchall(), [(
                "meta_workflow_jobs_meta_call_key_check",
                "CHECK (((NOT writes_meta) OR ((meta_call_key IS NOT NULL) AND (btrim(meta_call_key) <> ''::text))))",
            )])
            cur.execute("SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'meta_cr_object_locks_tenant_id_cr_id_fkey'")
            row = cur.fetchone()
            self.assertIsNotNone(row)
            self.assertIn("REFERENCES campaign_write_requests(tenant_id, id) ON DELETE CASCADE", row[0])
            cur.execute("SELECT COUNT(*) FROM schema_migrations WHERE version = %s", (VERSION,))
            self.assertEqual(cur.fetchone()[0], 1)
            cur.execute("SELECT proname FROM pg_proc WHERE proname = 'ptt_meta_k0_active'")
            self.assertEqual(cur.fetchall(), [], "D3 adds the K0 function, not D2")

    def test_append_only_steps_and_approvals(self) -> None:
        e = self.errors
        with self.admin.cursor() as cur:
            cur.execute("BEGIN")
            try:
                cur.execute(
                    """INSERT INTO meta_workflow_steps (tenant_id, workflow_id, workflow_type, to_state, idempotency_key)
                       VALUES (%s, %s, 'change_request', 'DRAFT', 'start') RETURNING id""",
                    (TENANT_A, self.key("append")),
                )
                step_id = cur.fetchone()[0]
                for statement in ("UPDATE meta_workflow_steps SET reason = 'x' WHERE id = %s",
                                  "DELETE FROM meta_workflow_steps WHERE id = %s"):
                    cur.execute("SAVEPOINT s")
                    with self.assertRaisesRegex(e.RaiseException, "meta_workflow_steps_append_only"):
                        cur.execute(statement, (step_id,))
                    cur.execute("ROLLBACK TO SAVEPOINT s")
                for table in ("meta_workflow_steps", "change_request_approvals"):
                    cur.execute("SAVEPOINT s")
                    with self.assertRaisesRegex(e.RaiseException, f"{table}_append_only"):
                        cur.execute(f"TRUNCATE {table}")
                    cur.execute("ROLLBACK TO SAVEPOINT s")
            finally:
                cur.execute("ROLLBACK")

    def test_meta_call_key_must_not_be_blank(self) -> None:
        e = self.errors
        for value in ("", "   ", None):
            with self.subTest(value=value), self.admin.cursor() as cur:
                cur.execute("BEGIN")
                try:
                    with self.assertRaises(e.CheckViolation):
                        cur.execute(
                            """INSERT INTO meta_workflow_jobs (tenant_id, workflow_id, job_type, idempotency_key, writes_meta, meta_call_key)
                               VALUES (%s, 'wf', 'noop', %s, true, %s)""",
                            (TENANT_A, self.key(f"mck-{value!r}"), value),
                        )
                finally:
                    cur.execute("ROLLBACK")
        with self.admin.cursor() as cur:
            cur.execute("BEGIN")
            cur.execute(
                """INSERT INTO meta_workflow_jobs (tenant_id, workflow_id, job_type, idempotency_key, writes_meta, meta_call_key)
                   VALUES (%s, 'wf', 'noop', %s, true, ' call-1 '), (%s, 'wf', 'noop', %s, false, NULL)""",
                (TENANT_A, self.key("mck-ok"), TENANT_A, self.key("mck-nowrite")),
            )
            cur.execute("ROLLBACK")

    def test_rls_on_new_tables(self) -> None:
        e = self.errors
        app = _connect(self.url, user=APP_ROLE)
        try:
            with app.cursor() as cur:
                cur.execute("BEGIN")
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                cur.execute(
                    """INSERT INTO meta_workflow_steps (tenant_id, workflow_id, workflow_type, to_state, idempotency_key)
                       VALUES (%s, %s, 'change_request', 'DRAFT', 'start')""",
                    (TENANT_A, self.key("rls")),
                )
                cur.execute("SELECT COUNT(*) FROM meta_workflow_steps WHERE workflow_id = %s", (self.key("rls"),))
                self.assertEqual(cur.fetchone()[0], 1)
                cur.execute("SAVEPOINT s")
                with self.assertRaises(e.InsufficientPrivilege):
                    cur.execute(
                        """INSERT INTO meta_workflow_steps (tenant_id, workflow_id, workflow_type, to_state, idempotency_key)
                           VALUES (%s, %s, 'change_request', 'DRAFT', 'start')""",
                        (TENANT_B, self.key("rls-b")),
                    )
                cur.execute("ROLLBACK TO SAVEPOINT s")
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_B,))
                cur.execute("SELECT COUNT(*) FROM meta_workflow_steps WHERE workflow_id = %s", (self.key("rls"),))
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute("ROLLBACK")
            for setting in (None, ""):
                for table in NEW_TABLES:
                    with self.subTest(table=table, setting=setting), app.cursor() as cur:
                        cur.execute("BEGIN")
                        try:
                            if setting is not None:
                                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (setting,))
                            cur.execute(f"SELECT COUNT(*) FROM {table}")
                            self.assertEqual(cur.fetchone()[0], 0)
                        finally:
                            cur.execute("ROLLBACK")
        finally:
            app.close()
        self.assertGreaterEqual(self.admin_count("SELECT COUNT(*) FROM meta_workflow_steps"), 0)


class TestD2Repository(_D2Case):
    def setUp(self) -> None:
        self.repo = PostgresChangeRequestRepository(self.app_connect())

    def create(self, key: str, objects: list[tuple[str, str]], tenant: str = TENANT_A, client: str = CLIENT_A,
               repo: Any = None, **kw: Any):
        return create_change_request(
            repo or self.repo, tenant_id=tenant, client_id=client, submitted_by="d2-test", source="human",
            idempotency_key=self.key(key), items=[ChangeItem(level, oid, 1, 2) for level, oid in objects],
            action="increase_budget", environ=ON, **kw,
        )

    def obj(self, name: str) -> str:
        return f"{self.run_id}-{name}"

    def locks_of(self, cr_id: str) -> list[tuple[str, str]]:
        with self.admin.cursor() as cur:
            cur.execute("SELECT object_level, object_id FROM meta_cr_object_locks WHERE cr_id = %s ORDER BY 1, 2", (cr_id,))
            return cur.fetchall()

    def test_create_replay_conflict_and_rows(self) -> None:
        objects = [("campaign", self.obj("c1")), ("adset", self.obj("s1")), ("adset", self.obj("s2"))]
        first = self.create("multi", objects)
        self.assertTrue(first.created)
        cr = first.change_request
        self.assertEqual(cr.status, "DRAFT")
        self.assertEqual(self.admin_count("SELECT COUNT(*) FROM change_request_items WHERE cr_id = %s", cr.id), 3)
        self.assertEqual(self.locks_of(cr.id), sorted(objects))
        with self.admin.cursor() as cur:
            cur.execute("SELECT state FROM meta_workflow_state WHERE tenant_id = %s AND workflow_id = %s", (TENANT_A, f"cr:{cr.id}"))
            self.assertEqual(cur.fetchone()[0], "DRAFT")
            cur.execute("SELECT metadata->>'fingerprint' FROM meta_workflow_steps WHERE workflow_id = %s AND idempotency_key = 'cr:start'",
                        (f"cr:{cr.id}",))
            self.assertRegex(cur.fetchone()[0], r"^[0-9a-f]{64}$")
            cur.execute("SELECT change_type, status, external_campaign_id, source FROM campaign_write_requests WHERE id = %s", (cr.id,))
            self.assertEqual(cur.fetchone(), ("daily_budget", "DRAFT", self.obj("c1"), "human"))
        again = self.create("multi", list(reversed(objects)))
        self.assertFalse(again.created)
        self.assertEqual(again.change_request.id, cr.id)
        with self.assertRaises(IdempotencyConflictError):
            self.create("multi", objects[:1])
        self.assertEqual(self.admin_count("SELECT COUNT(*) FROM campaign_write_requests WHERE idempotency_key = %s",
                                          self.key("multi")), 1)

    def test_lock_conflict_rolls_back_everything(self) -> None:
        held = self.create("held", [("campaign", self.obj("lock"))]).change_request
        with self.assertRaises(ObjectLockedError) as ctx:
            self.create("blocked", [("campaign", self.obj("free")), ("campaign", self.obj("lock"))])
        self.assertEqual(ctx.exception.held_by, held.id)
        self.assertEqual(self.admin_count("SELECT COUNT(*) FROM campaign_write_requests WHERE idempotency_key = %s",
                                          self.key("blocked")), 0)
        self.assertEqual(self.admin_count("SELECT COUNT(*) FROM meta_cr_object_locks WHERE object_id = %s", self.obj("free")), 0)

    def test_terminal_transition_releases_locks_and_frees_the_object(self) -> None:
        cr = self.create("term", [("campaign", self.obj("t")), ("ad", self.obj("t-ad"))]).change_request
        for a, b in (("DRAFT", "POLICY_CHECK"), ("POLICY_CHECK", "PENDING_APPROVAL")):
            transition_change_request(self.repo, tenant_id=TENANT_A, cr_id=cr.id, from_state=a, to_state=b,
                                      idempotency_key=f"{a}->{b}", actor_id="u1", environ=ON)
        self.assertEqual(len(self.locks_of(cr.id)), 2)
        replay = transition_change_request(self.repo, tenant_id=TENANT_A, cr_id=cr.id, from_state="DRAFT",
                                           to_state="POLICY_CHECK", idempotency_key="DRAFT->POLICY_CHECK", environ=ON)
        self.assertTrue(replay.replayed)
        with self.assertRaises(WorkflowIdempotencyConflict):
            transition_change_request(self.repo, tenant_id=TENANT_A, cr_id=cr.id, from_state="PENDING_APPROVAL",
                                      to_state="CANCELLED", idempotency_key="DRAFT->POLICY_CHECK", environ=ON)
        done = transition_change_request(self.repo, tenant_id=TENANT_A, cr_id=cr.id, from_state="PENDING_APPROVAL",
                                         to_state="CANCELLED", idempotency_key="cancel", environ=ON)
        self.assertEqual(done.change_request.status, "CANCELLED")
        self.assertEqual(self.locks_of(cr.id), [])
        self.assertTrue(self.create("term-next", [("campaign", self.obj("t"))]).created)
        with self.admin.cursor() as cur:
            cur.execute("SELECT from_state, to_state, actor_id FROM meta_workflow_steps WHERE workflow_id = %s ORDER BY created_at, id",
                        (f"cr:{cr.id}",))
            self.assertEqual(cur.fetchall(), [(None, "DRAFT", None), ("DRAFT", "POLICY_CHECK", "u1"),
                                              ("POLICY_CHECK", "PENDING_APPROVAL", "u1"), ("PENDING_APPROVAL", "CANCELLED", None)])

    def test_two_tenants_share_keys_and_objects(self) -> None:
        a = self.create("shared", [("campaign", self.obj("shared"))], tenant=TENANT_A, client=CLIENT_A)
        b = self.create("shared", [("campaign", self.obj("shared"))], tenant=TENANT_B, client=CLIENT_B)
        self.assertTrue(a.created and b.created)
        self.assertNotEqual(a.change_request.id, b.change_request.id)
        with self.assertRaises(crmod.ChangeRequestError) as ctx:
            transition_change_request(self.repo, tenant_id=TENANT_B, cr_id=a.change_request.id, from_state="DRAFT",
                                      to_state="POLICY_CHECK", idempotency_key="x", environ=ON)
        self.assertEqual(ctx.exception.code, "not_found")

    def test_legacy_row_blocks_campaign(self) -> None:
        campaign = self.obj("legacy")
        with self.admin.cursor() as cur:
            cur.execute(
                """INSERT INTO campaign_write_requests (tenant_id, client_id, external_campaign_id, new_value, submitted_by, status)
                   VALUES (%s, %s, %s, '{}', 'd2-legacy', 'pending_approval') RETURNING id::text""",
                (TENANT_A, CLIENT_A, campaign),
            )
            legacy_id = cur.fetchone()[0]
        with self.assertRaises(ObjectLockedError) as ctx:
            self.create("legacy", [("campaign", campaign)])
        self.assertEqual(ctx.exception.held_by, legacy_id)
        with self.assertRaises(ObjectLockedError):
            self.create("legacy-adset", [("adset", self.obj("legacy-s"))], campaign_id=campaign)
        with self.admin.cursor() as cur:
            cur.execute("UPDATE campaign_write_requests SET status = 'withdrawn' WHERE id = %s", (legacy_id,))
        self.assertTrue(self.create("legacy-after", [("campaign", campaign)]).created)

    def _concurrent(self, first_key: str, second_key: str, first_obj: str, second_obj: str, second_items_new: int = 2):
        gate, reached = threading.Event(), threading.Event()
        gated = PostgresChangeRequestRepository(
            lambda: GatedConnection(_connect(self.url, autocommit=False, user=APP_ROLE), gate, reached)
        )
        out: dict[str, Any] = {}

        def first() -> None:
            out["a"] = self.create(first_key, [("campaign", first_obj)], repo=gated)

        def second() -> None:
            try:
                out["b"] = create_change_request(
                    self.repo, tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by="d2-test", source="human",
                    idempotency_key=self.key(second_key), items=[ChangeItem("campaign", second_obj, 1, second_items_new)],
                    action="increase_budget", environ=ON,
                )
            except Exception as exc:  # surfaced to the test thread
                out["b_error"] = exc

        ta = threading.Thread(target=first)
        ta.start()
        self.assertTrue(reached.wait(10), "first transaction never reached COMMIT")
        tb = threading.Thread(target=second)
        tb.start()
        deadline = time.time() + 10
        while time.time() < deadline:
            if self.admin_count(
                "SELECT COUNT(*) FROM pg_stat_activity WHERE usename = %s AND wait_event_type = 'Lock'", APP_ROLE
            ) >= 1:
                break
            time.sleep(0.05)
        else:
            gate.set()
            self.fail("second transaction did not wait on the first")
        gate.set()
        ta.join(10)
        tb.join(10)
        return out

    def test_concurrent_creates_on_one_object_one_wins(self) -> None:
        obj = self.obj("race-obj")
        out = self._concurrent("race-a", "race-b", obj, obj)
        self.assertTrue(out["a"].created)
        self.assertIsInstance(out.get("b_error"), ObjectLockedError)
        self.assertEqual(out["b_error"].held_by, out["a"].change_request.id)
        self.assertEqual(self.admin_count("SELECT COUNT(*) FROM campaign_write_requests WHERE idempotency_key = %s",
                                          self.key("race-b")), 0)

    def test_concurrent_same_key_same_content_replays(self) -> None:
        obj = self.obj("race-key")
        out = self._concurrent("race-key", "race-key", obj, obj)
        self.assertNotIn("b_error", out)
        self.assertTrue(out["a"].created)
        self.assertFalse(out["b"].created)
        self.assertEqual(out["b"].change_request.id, out["a"].change_request.id)

    def test_concurrent_same_key_other_content_conflicts(self) -> None:
        obj = self.obj("race-key2")
        out = self._concurrent("race-key2", "race-key2", obj, obj, second_items_new=99)
        self.assertIsInstance(out.get("b_error"), IdempotencyConflictError)


class TestD2WorkflowAdapterAndWorker(_D2Case):
    def setUp(self) -> None:
        self.port = PostgresWorkflowAdapter(self.app_connect())

    def test_state_steps_and_tenant_isolation(self) -> None:
        wf = self.key("wf")
        for tenant in (TENANT_A, TENANT_B):
            self.port.start(workflow_type="change_request", workflow_id=wf, tenant_id=tenant,
                            initial_state="DRAFT", idempotency_key="start", detail={"n": 1})
        step = self.port.transition(workflow_id=wf, tenant_id=TENANT_A, from_state="DRAFT", to_state="POLICY_CHECK",
                                    idempotency_key="t1", actor_id="u1", reason="r")
        self.assertEqual((step.actor_id, step.reason), ("u1", "r"))
        again = self.port.transition(workflow_id=wf, tenant_id=TENANT_A, from_state="DRAFT", to_state="POLICY_CHECK",
                                     idempotency_key="t1")
        self.assertEqual(again, step)
        with self.assertRaises(WorkflowConflict):
            self.port.transition(workflow_id=wf, tenant_id=TENANT_A, from_state="DRAFT", to_state="POLICY_CHECK",
                                 idempotency_key="t2")
        self.assertEqual(self.port.current_state(wf, tenant_id=TENANT_A), "POLICY_CHECK")
        self.assertEqual(self.port.current_state(wf, tenant_id=TENANT_B), "DRAFT")
        self.assertEqual([s.to_state for s in self.port.history(wf, tenant_id=TENANT_A)], ["DRAFT", "POLICY_CHECK"])
        self.assertEqual([s.to_state for s in self.port.history(wf, tenant_id=TENANT_B)], ["DRAFT"])
        with self.assertRaises(WorkflowError):
            self.port.due_timers(limit=1)
        self.assertIsInstance(self.port.due_timers(limit=1, tenant_id=TENANT_A), list)

    def test_jobs_and_worker_pass_per_tenant(self) -> None:
        job_type = self.key("job")
        ja = self.port.enqueue(job_type=job_type, tenant_id=TENANT_A, payload={"x": 1}, idempotency_key=self.key("j1"), workflow_id="wf-a")
        self.assertEqual(self.port.enqueue(job_type=job_type, tenant_id=TENANT_A, payload={"x": 1}, idempotency_key=self.key("j1"), workflow_id="wf-a").job_id, ja.job_id)
        jb = self.port.enqueue(job_type=job_type, tenant_id=TENANT_B, payload={"x": 2}, idempotency_key=self.key("j1"), workflow_id="wf-b")
        self.assertNotEqual(ja.job_id, jb.job_id)
        result = run_worker_pass_per_tenant(self.app_connect(), worker_id="w1", job_types=[job_type])
        self.assertEqual(result.errors, [])
        self.assertEqual(sorted((t, j.job_id) for t, j in result.jobs), sorted([(TENANT_A, ja.job_id), (TENANT_B, jb.job_id)]))
        second = run_worker_pass_per_tenant(self.app_connect(), worker_id="w2", job_types=[job_type],
                                            tenants=[TENANT_A, TENANT_B])
        self.assertEqual(second.jobs, [])
        done = self.port.complete(ja.job_id, worker_id="w1", tenant_id=TENANT_A)
        self.assertEqual(done.status, "done")
        with self.assertRaises(WorkflowConflict):
            self.port.complete(jb.job_id, worker_id="w1", tenant_id=TENANT_A)
        failed = self.port.fail(jb.job_id, worker_id="w1", error="boom", tenant_id=TENANT_B)
        self.assertIn(failed.status, ("failed", "dead"))


if __name__ == "__main__":
    unittest.main()
