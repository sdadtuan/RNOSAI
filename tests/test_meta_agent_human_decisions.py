"""B14 human decisions and baseline coverage. No LLM and no Meta writes."""
from __future__ import annotations

import os
import unittest
from datetime import date

from ptt_meta.entity_sync import persist_manual_edits
from ptt_meta.human_decisions import (
    CRM_DEAL_SQL,
    CRM_LEAD_COUNT_SQL,
    DECISION_FLAG,
    attach_crm_counts,
    coverage_report,
    decision_log_enabled,
    fill_daily_crm,
)
from tests.meta_agent_env import restored_env

TENANT = "00000000-0000-4000-8000-0000000000e1"


class TestCoverage(unittest.TestCase):
    def test_gap_and_empty_field(self) -> None:
        report = coverage_report(
            [
                {"date": date(2026, 12, 1), "fields": {"budget": 1, "status": "ACTIVE", "learning_status": "UNKNOWN", "spend": 10, "results": 1, "crm_leads": 1}},
                {"date": date(2026, 12, 2), "fields": {"budget": 1, "status": "ACTIVE", "learning_status": "UNKNOWN", "spend": None, "results": 1, "crm_leads": 1}},
                {"date": date(2026, 12, 4), "fields": {"budget": 1, "status": "ACTIVE", "learning_status": "UNKNOWN", "spend": 10, "results": 1, "crm_leads": 1}},
            ]
        )
        self.assertEqual(report["missing_days"], 1)
        self.assertEqual(report["consecutive_days"], 1)
        self.assertEqual(report["missing_fields"], ["spend"])

    def test_flag_off_does_not_write(self) -> None:
        self.assertFalse(decision_log_enabled())
        os.environ[DECISION_FLAG] = "0"
        self.assertEqual(
            persist_manual_edits(
                None,
                tenant_id=TENANT,
                previous={"id": "as1", "daily_budget": 100, "status": "ACTIVE", "bid": 1, "targeting": {}},
                current={"id": "as1", "daily_budget": 80, "status": "ACTIVE", "bid": 1, "targeting": {}},
            ),
            [],
        )
        os.environ.pop(DECISION_FLAG, None)


class TestDailyCrmLeads(unittest.TestCase):
    def test_count_sql_does_not_read_contact_fields(self) -> None:
        self.assertNotIn("phone", CRM_LEAD_COUNT_SQL)
        self.assertNotIn("email", CRM_LEAD_COUNT_SQL)
        self.assertNotIn("full_name", CRM_LEAD_COUNT_SQL)
        self.assertNotIn("phone", CRM_DEAL_SQL)
        self.assertNotIn("email", CRM_DEAL_SQL)
        self.assertNotIn("full_name", CRM_DEAL_SQL)

    def test_leads_for_a_day_come_from_crm_leads(self) -> None:
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL", "").strip()
        if not url:
            self.skipTest("PTT_META_TENANT_TEST_DATABASE_URL is not set")
        import psycopg2

        conn = psycopg2.connect(url, connect_timeout=3)
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass('public.crm_leads')")
            existed = cur.fetchone()[0] is not None
            if not existed:
                cur.execute(
                    """
                    CREATE TABLE crm_leads (
                        sqlite_lead_id bigint PRIMARY KEY,
                        agency_client_id uuid,
                        campaign_id text,
                        received_at timestamptz,
                        created_at timestamptz,
                        is_duplicate boolean NOT NULL DEFAULT FALSE
                    )
                    """
                )
        client = "00000000-0000-4000-8000-0000000000c9"
        try:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO crm_leads (sqlite_lead_id, agency_client_id, campaign_id, received_at, is_duplicate)
                    VALUES (91001, %s::uuid, 'camp', '2026-12-15T01:00:00Z', FALSE),
                           (91002, %s::uuid, 'camp', '2026-12-15T08:00:00Z', FALSE),
                           (91003, %s::uuid, 'camp', '2026-12-14T08:00:00Z', FALSE)
                    """,
                    (client, client, client),
                )
            counts = fill_daily_crm(conn, client_id=client, campaign_id="camp", day=date(2026, 12, 15))
            self.assertEqual(counts["crm_leads"], 2)
            self.assertEqual(counts["lead_source"], "crm_leads")
            self.assertEqual(counts["deal_source"], "absent")
            self.assertIsNone(counts["crm_deals"])
            fields = attach_crm_counts({"budget": 1, "status": "ACTIVE", "learning_status": "UNKNOWN", "spend": 1, "results": 1}, counts)
            report = coverage_report([{"date": date(2026, 12, 15), "fields": fields}])
            self.assertNotIn("crm_leads", report["missing_fields"])
            self.assertEqual(counts["deal_source"], "absent")
        finally:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM crm_leads WHERE sqlite_lead_id IN (91001, 91002, 91003)")
                if not existed:
                    cur.execute("DROP TABLE crm_leads")
            conn.close()

    def test_won_deal_value_is_counted_without_contact_fields(self) -> None:
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL", "").strip()
        if not url:
            self.skipTest("PTT_META_TENANT_TEST_DATABASE_URL is not set")
        import psycopg2

        conn = psycopg2.connect(url, connect_timeout=3)
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass('public.crm_leads')")
            existed = cur.fetchone()[0] is not None
            if not existed:
                cur.execute(
                    """
                    CREATE TABLE crm_leads (
                        sqlite_lead_id bigint PRIMARY KEY,
                        agency_client_id uuid,
                        campaign_id text,
                        status text,
                        meta_json jsonb,
                        received_at timestamptz,
                        created_at timestamptz,
                        is_duplicate boolean NOT NULL DEFAULT FALSE
                    )
                    """
                )
            else:
                cur.execute("ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS status text")
                cur.execute("ALTER TABLE crm_leads ADD COLUMN IF NOT EXISTS meta_json jsonb")
        client = "00000000-0000-4000-8000-0000000000c9"
        try:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO crm_leads (
                        sqlite_lead_id, agency_client_id, campaign_id, status, meta_json, received_at, is_duplicate
                    ) VALUES
                    (91011, %s::uuid, 'camp', 'chot', '{"deal_value_vnd": 500000}', '2026-12-15T02:00:00Z', FALSE),
                    (91012, %s::uuid, 'camp', 'moi', '{"deal_value_vnd": 900000}', '2026-12-15T03:00:00Z', FALSE)
                    """,
                    (client, client),
                )
            counts = fill_daily_crm(conn, client_id=client, campaign_id="camp", day=date(2026, 12, 15))
            self.assertEqual(counts["crm_deals"], 1)
            self.assertEqual(counts["crm_deal_value_vnd"], 500000.0)
            self.assertEqual(counts["deal_source"], "crm_leads.meta_json.deal_value_vnd")
        finally:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM crm_leads WHERE sqlite_lead_id IN (91011, 91012)")
                if not existed:
                    cur.execute("DROP TABLE crm_leads")
            conn.close()


class TestHumanDecisionRows(unittest.TestCase):
    def setUp(self) -> None:
        self.url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL", "").strip()
        if not self.url:
            self.skipTest("PTT_META_TENANT_TEST_DATABASE_URL is not set")
        import psycopg2

        self.conn = psycopg2.connect(self.url, connect_timeout=3)
        self.conn.autocommit = True
        with self.conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS meta_human_decisions (
                    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
                    tenant_id uuid NOT NULL,
                    object_ref text NOT NULL,
                    field text NOT NULL,
                    old_value text,
                    new_value text,
                    actor text,
                    detected_at timestamptz NOT NULL DEFAULT NOW(),
                    source text NOT NULL,
                    UNIQUE (tenant_id, object_ref, field, old_value, new_value)
                )
                """
            )
        self.conn.autocommit = False

    def tearDown(self) -> None:
        if getattr(self, "conn", None) is None:
            return
        self.conn.rollback()
        self.conn.autocommit = True
        with self.conn.cursor() as cur:
            cur.execute("DROP TABLE IF EXISTS meta_human_decisions CASCADE")
        self.conn.close()

    def test_budget_change_is_one_row_and_a_system_cr_is_not(self) -> None:
        previous = {"id": "as1", "daily_budget": 100, "status": "ACTIVE", "bid": 1, "targeting": {"geo": ["VN"], "email": "a@b.com"}}
        current = {"id": "as1", "daily_budget": 80, "status": "ACTIVE", "bid": 1, "targeting": {"geo": ["VN"], "email": "a@b.com"}}
        with restored_env(**{DECISION_FLAG: "1"}):
            first = persist_manual_edits(self.conn, tenant_id=TENANT, previous=previous, current=current, actor="staff-1")
            second = persist_manual_edits(self.conn, tenant_id=TENANT, previous=previous, current=current, actor="staff-1")
            self.conn.commit()
        self.assertEqual(len(first), 1)
        self.assertEqual(second, [])
        import psycopg2

        other = psycopg2.connect(self.url)
        try:
            with other.cursor() as cur:
                cur.execute("SELECT field, old_value, new_value FROM meta_human_decisions WHERE tenant_id = %s::uuid", (TENANT,))
                rows = cur.fetchall()
        finally:
            other.close()
        self.assertEqual(rows, [("daily_budget", "100", "80")])
        with restored_env(**{DECISION_FLAG: "1"}):
            skipped = persist_manual_edits(
                self.conn,
                tenant_id=TENANT,
                previous=previous,
                current={"id": "as1", "daily_budget": 70, "status": "ACTIVE", "bid": 1, "targeting": {"geo": ["VN"], "email": "a@b.com"}},
                applied_change_requests=[{"object_id": "as1", "field": "daily_budget"}],
            )
            self.conn.commit()
        self.assertEqual(skipped, [])
