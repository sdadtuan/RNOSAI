"""B4: append-only audit chain and tenant role isolation."""
from __future__ import annotations

import os
import unittest
import uuid
from pathlib import Path

from ptt_meta.audit_log import (
    AUDIT_LOG_FLAG,
    AuditLogError,
    append_audit_event,
    chain_hash,
    canonical_record,
    verify_audit_chain,
)
from ptt_meta.audit_stub import AuditEvent
from tests.test_meta_agent_tenant_scope import DOWN as TENANT_DOWN
from tests.test_meta_agent_tenant_scope import UP as TENANT_UP
from tests.test_meta_agent_tenant_scope import _bootstrap, _exec_file

ROOT = Path(__file__).resolve().parents[1]
AUDIT_UP = ROOT / "docs/specs/2026-12-15-meta-agent-audit.sql"
AUDIT_DOWN = ROOT / "docs/specs/2026-12-15-meta-agent-audit.down.sql"
RBAC_UP = ROOT / "docs/specs/2026-12-15-meta-agent-tenant-rbac.sql"
RBAC_DOWN = ROOT / "docs/specs/2026-12-15-meta-agent-tenant-rbac.down.sql"
PTT = "00000000-0000-4000-8000-000000000001"
TENANT_A = "00000000-0000-4000-8000-00000000000a"
TENANT_B = "00000000-0000-4000-8000-00000000000b"


class TestAuditHash(unittest.TestCase):
    def test_chain_detects_a_changed_record(self) -> None:
        first = {
            "seq": 1,
            "tenant_id": PTT,
            "actor": "job",
            "action": "audit.write",
            "object_ref": "meta_alerts",
            "before": None,
            "after": {"error": "tenant_scope_denied"},
            "request_id": None,
            "created_at": "2026-12-15T00:00:00.000000Z",
            "prev_hash": "0" * 64,
        }
        first_hash = chain_hash(first["prev_hash"], canonical_record(first))
        tampered = dict(first)
        tampered["action"] = "audit.changed"
        self.assertNotEqual(chain_hash(first["prev_hash"], canonical_record(tampered)), first_hash)


class TestAuditMigration(unittest.TestCase):
    def test_update_delete_rejected_and_chain_break_is_detected(self) -> None:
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
        from tests.meta_agent_env import restored_env

        with restored_env(DATABASE_URL=url, **{AUDIT_LOG_FLAG: "1"}):
            self._run_audit_migration(conn)

    def _run_audit_migration(self, conn: object) -> None:
        import psycopg2

        try:
            with conn.cursor() as cur:
                _cleanup(cur)
                _bootstrap(cur)
                cur.execute("SELECT set_config('app.default_tenant_id', %s, false)", (PTT,))
                _exec_file(cur, TENANT_UP)
                _exec_file(cur, AUDIT_UP)
                _exec_file(cur, RBAC_UP)
                cur.execute(
                    "INSERT INTO tenants (id, name, status) VALUES (%s::uuid, 'Tenant A', 'active'), (%s::uuid, 'Tenant B', 'active') ON CONFLICT (id) DO NOTHING",
                    (TENANT_A, TENANT_B),
                )
            conn.commit()

            os.environ[AUDIT_LOG_FLAG] = "0"
            with self.assertRaises(AuditLogError):
                append_audit_event(AuditEvent(action="audit.write", actor="job", object_ref="meta_alerts", tenant_id=PTT))
            self.assertEqual(verify_audit_chain(PTT).get("reason"), "audit_log_disabled")

            os.environ[AUDIT_LOG_FLAG] = "1"
            append_audit_event(
                AuditEvent(action="audit.write", actor="job", object_ref="meta_alerts", tenant_id=PTT, after={"error": "none"})
            )
            append_audit_event(
                AuditEvent(action="audit.write", actor="job", object_ref="meta_alerts", tenant_id=PTT, after={"error": "none"})
            )
            self.assertEqual(verify_audit_chain(PTT), {"ok": True, "rows": 2})

            with conn.cursor() as cur:
                with self.assertRaises(psycopg2.Error):
                    cur.execute("UPDATE meta_agent_audit_log SET action = 'changed'")
                conn.rollback()
                with self.assertRaises(psycopg2.Error):
                    cur.execute("DELETE FROM meta_agent_audit_log")
                conn.rollback()
                cur.execute("ALTER TABLE meta_agent_audit_log DISABLE TRIGGER ptt_meta_audit_log_block")
                cur.execute("UPDATE meta_agent_audit_log SET hash = 'broken' WHERE seq = 1")
                cur.execute("ALTER TABLE meta_agent_audit_log ENABLE TRIGGER ptt_meta_audit_log_block")
            conn.commit()
            broken = verify_audit_chain(PTT)
            self.assertEqual(broken.get("error"), "chain_broken")
            self.assertEqual(broken.get("seq"), 1)

            with conn.cursor() as cur:
                cur.execute(
                    "INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s::uuid, %s::uuid, 'user-1', 'media_buyer')",
                    (str(uuid.uuid4()), TENANT_A),
                )
                cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', false)")
                cur.execute("SELECT set_config('app.tenant_id', %s, false)", (TENANT_B,))
                cur.execute("SELECT user_ref FROM tenant_role_assignments")
                self.assertEqual(cur.fetchall(), [])
                cur.execute("SELECT set_config('app.tenant_id', %s, false)", (TENANT_A,))
                cur.execute("SELECT user_ref FROM tenant_role_assignments")
                self.assertEqual([row[0] for row in cur.fetchall()], ["user-1"])
            conn.rollback()
        finally:
            os.environ[AUDIT_LOG_FLAG] = "0"
            try:
                conn.rollback()
                with conn.cursor() as cur:
                    _exec_file(cur, RBAC_DOWN)
                    _exec_file(cur, AUDIT_DOWN)
                    _exec_file(cur, TENANT_DOWN)
                    _cleanup(cur)
                conn.commit()
            finally:
                conn.close()


def _cleanup(cur: object) -> None:
    statements = [
        "DROP TABLE IF EXISTS meta_agent_audit_log",
        "DROP FUNCTION IF EXISTS ptt_meta_audit_log_no_change()",
        "DROP TABLE IF EXISTS tenant_role_assignments",
        "DROP TABLE IF EXISTS tenant_role_templates",
        "DROP TABLE IF EXISTS clients CASCADE",
        "DROP TABLE IF EXISTS client_channel_accounts CASCADE",
        "DROP TABLE IF EXISTS daily_performance CASCADE",
        "DROP TABLE IF EXISTS meta_alerts CASCADE",
        "DROP TABLE IF EXISTS campaign_write_requests CASCADE",
        "DROP TABLE IF EXISTS meta_report_schedules CASCADE",
        "DROP TABLE IF EXISTS tenants CASCADE",
    ]
    for statement in statements:
        cur.execute(statement)  # type: ignore[attr-defined]
