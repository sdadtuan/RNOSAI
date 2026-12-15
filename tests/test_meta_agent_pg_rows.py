"""B10-B13 rows are written and read on the test Postgres."""
from __future__ import annotations

import os
import unittest
from datetime import date

from ptt_meta.account_health import HEALTH_FLAG, confirm_checklist, read_account_health
from ptt_meta.audit_rules import run_audit
from ptt_meta.entity_sync import AUDIT_FLAG, LEARNING_FLAG, sync_entities
from ptt_meta.handoff import HANDOFF_FLAG, open_handoff
from ptt_meta.pg_rows import (
    load_checklist_actor,
    load_entity,
    load_finding_codes,
    load_handoff_reason,
    load_health_status,
    load_param_ok,
    load_season_label,
    load_signal_score,
    load_snapshot_status,
    save_param_check,
    save_signal_snapshot,
)
from ptt_meta.seasonality import add_entry
from ptt_meta.signal_quality import check_event_params
from tests.meta_agent_env import restored_env

TENANT = "00000000-0000-4000-8000-0000000000d1"

DDL = """
CREATE TABLE IF NOT EXISTS meta_entities (
    id uuid PRIMARY KEY, tenant_id uuid NOT NULL, external_id text NOT NULL,
    entity_type text NOT NULL, learning_status text NOT NULL, learning_conversions int,
    last_significant_edit_at timestamptz, cooldown_until timestamptz,
    created_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS meta_entity_snapshots (
    id uuid PRIMARY KEY, tenant_id uuid NOT NULL, external_id text NOT NULL,
    learning_status text NOT NULL, body jsonb NOT NULL, captured_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS meta_audit_findings (
    id uuid PRIMARY KEY, tenant_id uuid NOT NULL, code text NOT NULL,
    severity text NOT NULL, object_id text NOT NULL, evidence jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS meta_account_health_snapshots (
    id uuid PRIMARY KEY, tenant_id uuid NOT NULL, ad_account_id text NOT NULL,
    account_status text NOT NULL, disable_reason text NOT NULL,
    spend_cap numeric, amount_spent numeric, balance numeric, age int,
    is_prepay boolean, funding_ok boolean, method_type text,
    rejected_ads_7d int NOT NULL DEFAULT 0, rejected_ads_30d int NOT NULL DEFAULT 0,
    captured_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS meta_onboarding_checklist (
    id uuid PRIMARY KEY, tenant_id uuid NOT NULL, item text NOT NULL,
    value jsonb NOT NULL, actor_id text NOT NULL, confirmed_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS meta_seasonality_calendar (
    id uuid PRIMARY KEY, tenant_id uuid NOT NULL, client_id uuid,
    date_from date NOT NULL, date_to date NOT NULL, label text NOT NULL,
    expected_effect text NOT NULL, factor numeric, created_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS meta_handoffs (
    id uuid PRIMARY KEY, tenant_id uuid NOT NULL, ad_account_id text NOT NULL,
    reason_code text NOT NULL, status text NOT NULL, created_at timestamptz NOT NULL DEFAULT NOW(),
    resolved_at timestamptz
);
CREATE TABLE IF NOT EXISTS meta_signal_quality_snapshots (
    id uuid PRIMARY KEY, tenant_id uuid NOT NULL, dataset_id text NOT NULL,
    event_name text NOT NULL, snapshot_date date NOT NULL, emq_score numeric,
    match_keys jsonb NOT NULL, event_coverage_pct numeric, dedupe jsonb, freshness jsonb,
    source text NOT NULL, created_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS meta_capi_param_checks (
    id uuid PRIMARY KEY, tenant_id uuid NOT NULL, event_name text NOT NULL,
    checks jsonb NOT NULL, ok boolean NOT NULL, checked_at timestamptz NOT NULL DEFAULT NOW()
);
"""

TABLES = (
    "meta_capi_param_checks",
    "meta_signal_quality_snapshots",
    "meta_handoffs",
    "meta_seasonality_calendar",
    "meta_onboarding_checklist",
    "meta_account_health_snapshots",
    "meta_audit_findings",
    "meta_entity_snapshots",
    "meta_entities",
)


class _Sink:
    def record(self, _event: object) -> None:
        return None


class TestPgRows(unittest.TestCase):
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
            for name in TABLES:
                cur.execute(f"DROP TABLE IF EXISTS {name} CASCADE")
        self.conn.close()

    def test_each_table_is_written_and_read_back(self) -> None:
        flags = {
            LEARNING_FLAG: "1",
            AUDIT_FLAG: "1",
            HEALTH_FLAG: "1",
            HANDOFF_FLAG: "1",
        }
        with restored_env(**flags):
            sync_entities(
                {"tenant_id": TENANT, "external_account_id": "act"},
                [{"id": "as1"}],
                reader=lambda _query: {
                    "effective_status": "ACTIVE",
                    "learning_stage_info": {"status": "LEARNING", "conversions": 3},
                },
                conn=self.conn,
            )
            run_audit(
                {
                    "tenant_id": TENANT,
                    "account_spend": 10,
                    "pixels": [],
                    "capi_enabled": True,
                    "ads": [],
                    "campaigns": [],
                    "adsets": [],
                    "crm_leads": [],
                    "checklist": {
                        "business_verified": True,
                        "admins_with_2fa": 2,
                        "backup_payment": True,
                        "dedicated_ad_account": True,
                    },
                },
                {"allowed_locations": ["VN"]},
                conn=self.conn,
            )
            read_account_health(
                {"tenant_id": TENANT, "external_account_id": "act"},
                reader=lambda _query: {"account_status": 1, "disable_reason": 0, "ads": []},
                conn=self.conn,
            )
            confirm_checklist(
                tenant_id=TENANT,
                item="business_verified",
                actor_id="staff-1",
                value=True,
                sink=_Sink(),
                conn=self.conn,
            )
            add_entry(
                [],
                tenant_id=TENANT,
                date_from=date(2026, 12, 1),
                date_to=date(2026, 12, 3),
                label="dot rieng",
                expected_effect="tang",
                conn=self.conn,
            )
            from ptt_meta.alert_dispatch import MemoryDispatchStore

            open_handoff(
                [],
                MemoryDispatchStore(),
                tenant_id=TENANT,
                ad_account_id="act",
                reason_code="rate_limited",
                conn=self.conn,
            )
            save_signal_snapshot(
                self.conn,
                {
                    "tenant_id": TENANT,
                    "dataset_id": "px",
                    "event_name": "Purchase",
                    "snapshot_date": "2026-12-15",
                    "emq_score": 6.2,
                    "match_keys": {"em": 80},
                    "event_coverage_pct": 70,
                    "dedupe": [],
                    "freshness": {},
                    "source": "api",
                },
            )
            checked = check_event_params({"action_source": "website", "user_data": {"em": "not-a-hash"}})
            save_param_check(
                self.conn,
                tenant_id=TENANT,
                event_name="Purchase",
                checks=checked["checks"],
                ok=checked["ok"],
            )
            self.conn.commit()

        import psycopg2

        other = psycopg2.connect(self.url)
        try:
            self.assertEqual(load_entity(other, TENANT, "as1")["learning_status"], "LEARNING")
            self.assertEqual(load_snapshot_status(other, TENANT, "as1"), "LEARNING")
            self.assertIn("AUD-01", load_finding_codes(other, TENANT))
            self.assertEqual(load_health_status(other, TENANT, "act"), "ACTIVE")
            self.assertEqual(load_checklist_actor(other, TENANT, "business_verified"), "staff-1")
            self.assertEqual(load_season_label(other, TENANT), "dot rieng")
            self.assertEqual(load_handoff_reason(other, TENANT, "act"), "rate_limited")
            self.assertEqual(load_signal_score(other, TENANT, "px"), 6.2)
            self.assertFalse(load_param_ok(other, TENANT, "Purchase"))
        finally:
            other.close()
