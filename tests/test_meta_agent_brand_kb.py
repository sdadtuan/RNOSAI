"""B15 brand kit and knowledge base on the test Postgres."""
from __future__ import annotations

import os
import unittest
from datetime import date, timedelta

from ptt_meta.brand_kb import (
    APPROVED,
    BRAND_KB_FLAG,
    EXPIRED,
    add_claim,
    approve_source,
    create_brand_kit,
    create_source,
    expire_sources,
    get_kb_claims,
    portal_approve_source,
    portal_list_sources,
)
from tests.meta_agent_env import restored_env

TENANT_A = "00000000-0000-4000-8000-0000000000a1"
TENANT_B = "00000000-0000-4000-8000-0000000000b2"
CLIENT_A = "00000000-0000-4000-8000-0000000000c1"
CLIENT_B = "00000000-0000-4000-8000-0000000000c2"

DDL = """
CREATE TABLE brand_kits (
    id uuid PRIMARY KEY, tenant_id uuid NOT NULL, client_id uuid NOT NULL,
    version int NOT NULL DEFAULT 1, voice text NOT NULL DEFAULT ''
);
CREATE TABLE kb_sources (
    id uuid PRIMARY KEY, tenant_id uuid NOT NULL, client_id uuid NOT NULL,
    title text NOT NULL, file_ref text NOT NULL, provided_by text NOT NULL,
    approved_by text, approved_at timestamptz, valid_from date NOT NULL,
    valid_to date NOT NULL, status text NOT NULL
);
CREATE TABLE kb_claims (
    id uuid PRIMARY KEY, tenant_id uuid NOT NULL, client_id uuid NOT NULL,
    kb_source_id uuid NOT NULL REFERENCES kb_sources (id), claim_type text NOT NULL,
    text text NOT NULL, value_num numeric, unit text, currency text,
    re_project_id uuid, valid_from date NOT NULL, valid_to date NOT NULL
);
ALTER TABLE brand_kits ENABLE ROW LEVEL SECURITY;
ALTER TABLE brand_kits FORCE ROW LEVEL SECURITY;
CREATE POLICY ptt_meta_tenant_brand_kits ON brand_kits USING (
    current_setting('app.meta_tenant_rls', true) IS DISTINCT FROM 'on'
    OR (
        COALESCE(current_setting('app.tenant_id', true), '') <> ''
        AND tenant_id::text = current_setting('app.tenant_id', true)
        AND (
            COALESCE(current_setting('app.client_id', true), '') = ''
            OR client_id::text = current_setting('app.client_id', true)
        )
    )
);
"""


class TestBrandKb(unittest.TestCase):
    def setUp(self) -> None:
        self.url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL", "").strip()
        if not self.url:
            self.skipTest("PTT_META_TENANT_TEST_DATABASE_URL is not set")
        import psycopg2

        self.conn = psycopg2.connect(self.url, connect_timeout=3)
        self.conn.autocommit = True
        with self.conn.cursor() as cur:
            cur.execute(DDL)
        self.conn.autocommit = False

    def tearDown(self) -> None:
        if getattr(self, "conn", None) is None:
            return
        self.conn.rollback()
        self.conn.autocommit = True
        with self.conn.cursor() as cur:
            cur.execute("DROP TABLE IF EXISTS kb_claims CASCADE")
            cur.execute("DROP TABLE IF EXISTS kb_sources CASCADE")
            cur.execute("DROP TABLE IF EXISTS brand_kits CASCADE")
        self.conn.close()

    def test_tenant_a_cannot_read_tenant_b(self) -> None:
        create_brand_kit(self.conn, tenant_id=TENANT_A, client_id=CLIENT_A, voice="nhe")
        create_brand_kit(self.conn, tenant_id=TENANT_B, client_id=CLIENT_B, voice="manh")
        self.conn.commit()
        with self.conn.cursor() as cur:
            cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', false)")
            cur.execute("SELECT set_config('app.tenant_id', %s, false)", (TENANT_A,))
            cur.execute("SELECT set_config('app.client_id', '', false)")
            cur.execute("SELECT voice FROM brand_kits")
            voices = [row[0] for row in cur.fetchall()]
        self.assertEqual(voices, ["nhe"])

    def test_creator_cannot_approve_and_claims_respect_dates(self) -> None:
        today = date(2026, 12, 15)
        source = create_source(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            title="Bang gia",
            file_ref="store://tenant-a/bang-gia",
            provided_by="maker",
            valid_from=today - timedelta(days=1),
            valid_to=today + timedelta(days=10),
        )
        with restored_env(**{BRAND_KB_FLAG: "1"}):
            denied = approve_source(
                self.conn,
                source_id=source,
                approver_id="maker",
                caps=["kb_source:approve"],
                session_tenant=TENANT_A,
                resource_tenant=TENANT_A,
            )
            self.assertEqual(denied["error"], "creator_cannot_approve")
            approved = approve_source(
                self.conn,
                source_id=source,
                approver_id="checker",
                caps=["kb_source:approve"],
                session_tenant=TENANT_A,
                resource_tenant=TENANT_A,
            )
            self.assertTrue(approved["ok"])
        add_claim(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            source_id=source,
            claim_type="gia",
            text="gia niem yet",
            value_num=100,
            valid_from=today - timedelta(days=1),
            valid_to=today + timedelta(days=10),
        )
        old = create_source(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            title="Cu",
            file_ref="store://tenant-a/cu",
            provided_by="maker",
            valid_from=today - timedelta(days=20),
            valid_to=today - timedelta(days=2),
        )
        with restored_env(**{BRAND_KB_FLAG: "1"}):
            approve_source(
                self.conn,
                source_id=old,
                approver_id="checker",
                caps=["kb_source:approve"],
                session_tenant=TENANT_A,
                resource_tenant=TENANT_A,
            )
        add_claim(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            source_id=old,
            claim_type="gia",
            text="gia cu",
            valid_from=today - timedelta(days=20),
            valid_to=today - timedelta(days=2),
        )
        self.conn.commit()
        claims = get_kb_claims(self.conn, client_id=CLIENT_A, as_of=today)
        self.assertEqual([row["text"] if False else row["type"] for row in claims], ["gia"])
        self.assertEqual(len(claims), 1)
        self.assertEqual(claims[0]["value"], 100.0)

    def test_expiry_job_and_unset_warning_window(self) -> None:
        today = date(2026, 12, 15)
        overdue = create_source(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            title="Qua han",
            file_ref="store://tenant-a/qua-han",
            provided_by="maker",
            valid_from=today - timedelta(days=10),
            valid_to=today - timedelta(days=1),
        )
        soon = create_source(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            title="Sap han",
            file_ref="store://tenant-a/sap-han",
            provided_by="maker",
            valid_from=today - timedelta(days=1),
            valid_to=today + timedelta(days=2),
        )
        with restored_env(**{BRAND_KB_FLAG: "1"}):
            approve_source(
                self.conn,
                source_id=overdue,
                approver_id="checker",
                caps=["kb_source:approve"],
                session_tenant=TENANT_A,
                resource_tenant=TENANT_A,
            )
            approve_source(
                self.conn,
                source_id=soon,
                approver_id="checker",
                caps=["kb_source:approve"],
                session_tenant=TENANT_A,
                resource_tenant=TENANT_A,
            )
            result = expire_sources(self.conn, today=today, warn_days=None)
        self.assertEqual(result["reason"], "warn_days_unset")
        self.assertEqual(result["warnings"], [])
        self.assertEqual(result["expired"], 1)
        with self.conn.cursor() as cur:
            cur.execute("SELECT status FROM kb_sources WHERE id = %s::uuid", (overdue,))
            self.assertEqual(cur.fetchone()[0], EXPIRED)
            cur.execute("SELECT status FROM kb_sources WHERE id = %s::uuid", (soon,))
            self.assertEqual(cur.fetchone()[0], APPROVED)
        with restored_env(**{BRAND_KB_FLAG: "1"}):
            warned = expire_sources(self.conn, today=today, warn_days=3)
        self.assertIn(soon, warned["warnings"])

    def test_portal_client_cannot_see_or_approve_another_client(self) -> None:
        self.conn.autocommit = True
        with self.conn.cursor() as cur:
            cur.execute("ALTER TABLE kb_sources ENABLE ROW LEVEL SECURITY")
            cur.execute("ALTER TABLE kb_sources FORCE ROW LEVEL SECURITY")
            cur.execute("DROP POLICY IF EXISTS ptt_meta_tenant_kb_sources ON kb_sources")
            cur.execute(
                """
                CREATE POLICY ptt_meta_tenant_kb_sources ON kb_sources USING (
                    current_setting('app.meta_tenant_rls', true) IS DISTINCT FROM 'on'
                    OR (
                        COALESCE(current_setting('app.tenant_id', true), '') <> ''
                        AND tenant_id::text = current_setting('app.tenant_id', true)
                        AND (
                            COALESCE(current_setting('app.client_id', true), '') = ''
                            OR client_id::text = current_setting('app.client_id', true)
                        )
                    )
                )
                """
            )
        self.conn.autocommit = False
        create_source(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            title="Nguon A",
            file_ref="store://a",
            provided_by="maker-a",
            valid_from=date(2026, 12, 1),
            valid_to=date(2026, 12, 31),
        )
        source_b = create_source(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_B,
            title="Nguon B",
            file_ref="store://b",
            provided_by="maker-b",
            valid_from=date(2026, 12, 1),
            valid_to=date(2026, 12, 31),
        )
        self.conn.commit()
        visible = portal_list_sources(self.conn, tenant_id=TENANT_A, client_id=CLIENT_A)
        self.assertEqual(visible["titles"], ["Nguon A"])
        missing = portal_list_sources(self.conn, tenant_id=TENANT_A, client_id=None)
        self.assertEqual(missing["error"], "client_id_required")
        self.assertEqual(missing["titles"], [])
        with restored_env(**{BRAND_KB_FLAG: "1"}):
            denied = portal_approve_source(
                self.conn,
                tenant_id=TENANT_A,
                client_id=CLIENT_A,
                source_id=source_b,
                approver_id="checker",
                caps=["kb_source:approve"],
            )
            blocked = portal_approve_source(
                self.conn,
                tenant_id=TENANT_A,
                client_id=None,
                source_id=source_b,
                approver_id="checker",
                caps=["kb_source:approve"],
            )
        self.assertEqual(denied["error"], "not_found")
        self.assertEqual(blocked["error"], "client_id_required")
        with self.conn.cursor() as cur:
            cur.execute("SELECT set_config('app.meta_tenant_rls', 'off', false)")
            cur.execute("SELECT status FROM kb_sources WHERE id = %s::uuid", (source_b,))
            self.assertEqual(cur.fetchone()[0], "nháp")
