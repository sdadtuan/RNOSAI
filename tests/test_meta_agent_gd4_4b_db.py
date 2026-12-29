"""GĐ4 4B on Postgres. Throwaway DB only: name contains test, port is not 5432/5433."""
from __future__ import annotations

import json
import os
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlparse

from tests.meta_agent_net_guard import block_outbound_network

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2027-01-03-meta-agent-gd4-4b-cpql-revenue.sql"
DOWN = ROOT / "docs" / "specs" / "2027-01-03-meta-agent-gd4-4b-cpql-revenue.down.sql"
UP_4A = ROOT / "docs" / "specs" / "2027-01-02-meta-agent-gd4-4a-crm-attribution.sql"
URL_ENV = "PTT_META_GD4_4B_TEST_DATABASE_URL"
APP = "gd4_4b_rls_app"
TENANT_A = "b4000000-0000-4000-8000-00000000000a"
TENANT_B = "b4000000-0000-4000-8000-00000000000b"
CLIENT_A = "b4000000-0000-4000-8000-0000000000ca"
CLIENT_B = "b4000000-0000-4000-8000-0000000000cb"
PSQL = os.environ.get("PSQL", "/opt/homebrew/opt/postgresql@17/bin/psql")


def _require_safe_url() -> str:
    url = os.environ.get(URL_ENV, "").strip()
    if not url:
        raise unittest.SkipTest("no gd4 4b test database")
    parsed = urlparse(url)
    db = (parsed.path or "").lstrip("/")
    port = parsed.port or 5432
    if "test" not in db or port in {5432, 5433}:
        raise unittest.SkipTest("unsafe test database")
    return url


def _connect(url: str, user: str | None = None, password: str | None = None):
    import psycopg2

    parsed = urlparse(url)
    return psycopg2.connect(
        host=parsed.hostname or "127.0.0.1",
        port=parsed.port or 5432,
        dbname=(parsed.path or "").lstrip("/"),
        user=user or parsed.username or "postgres",
        password=password if password is not None else (parsed.password or ""),
    )


def _apply_sql(conn, path: Path) -> None:
    sql = path.read_text(encoding="utf-8")
    previous = conn.autocommit
    conn.autocommit = True
    with conn.cursor() as cur:
        cur.execute(sql)
    conn.autocommit = previous


class TestGd4bDb(unittest.TestCase):
    def setUp(self) -> None:
        self._net = block_outbound_network()
        self._net.__enter__()
        self._saved = {
            key: os.environ.get(key)
            for key in (
                "DATABASE_URL",
                "PTT_META_AGENT_CRM_CPQL_ENABLED",
                "PTT_META_AGENT_CRM_RULE_SCORE_ENABLED",
                "PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED",
                "PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED",
                "PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED",
                "PTT_META_AGENT_KILL_K0",
                "PTT_META_AGENT_TENANT_RLS_ENABLED",
            )
        }

    def tearDown(self) -> None:
        for key, value in self._saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        self._net.__exit__(None, None, None)

    @classmethod
    def setUpClass(cls) -> None:
        cls.url = _require_safe_url()
        cls.admin = _connect(cls.url)
        cls.admin.autocommit = True
        with cls.admin.cursor() as cur:
            cls.admin.autocommit = False
            _apply_sql(cls.admin, UP_4A)
            _apply_sql(cls.admin, UP)
            _apply_sql(cls.admin, UP)
            cls.admin.autocommit = True
            cur.execute(
                f"""
                DO $$
                BEGIN
                  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '{APP}') THEN
                    CREATE ROLE {APP} LOGIN PASSWORD 'gd4-test' NOSUPERUSER NOBYPASSRLS;
                  END IF;
                END $$;
                """
            )
            cur.execute(f"GRANT CONNECT ON DATABASE {urlparse(cls.url).path.lstrip('/')} TO {APP}")
            cur.execute(f"GRANT USAGE ON SCHEMA public TO {APP}")
            cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO {APP}")
            cur.execute(f"GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO {APP}")
            cur.execute(
                "INSERT INTO tenants (id, name) VALUES (%s::uuid, 'GD4B A'), (%s::uuid, 'GD4B B') ON CONFLICT (id) DO NOTHING",
                (TENANT_A, TENANT_B),
            )
            cur.execute(
                """
                INSERT INTO clients (id, tenant_id, code, name)
                VALUES (%s::uuid, %s::uuid, 'GD4BA', 'Client A'),
                       (%s::uuid, %s::uuid, 'GD4BB', 'Client B')
                ON CONFLICT (id) DO NOTHING
                """,
                (CLIENT_A, TENANT_A, CLIENT_B, TENANT_B),
            )

    @classmethod
    def tearDownClass(cls) -> None:
        cls.admin.close()

    def _hcm_day(self, moment: datetime):
        from ptt_meta.crm_kpi_common import lead_calendar_date

        return lead_calendar_date(moment, "Asia/Ho_Chi_Minh")

    def _enable_jobs(self) -> None:
        os.environ["DATABASE_URL"] = self.url
        os.environ["PTT_META_AGENT_TENANT_RLS_ENABLED"] = "1"
        os.environ.pop("PTT_META_AGENT_KILL_K0", None)

    def test_up_down_up_rls_and_4a_kept(self) -> None:
        conn = self.admin
        conn.autocommit = True
        _apply_sql(conn, DOWN)
        with conn.cursor() as cur:
            cur.execute("SELECT to_regclass('public.meta_lead_attribution')")
            self.assertIsNotNone(cur.fetchone()[0])
            cur.execute("SELECT 1 FROM schema_migrations WHERE version = 'gd4-4a-crm-attr'")
            self.assertIsNotNone(cur.fetchone())
            cur.execute(
                """
                SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'daily_performance' AND column_name = 'leads_qualified'
                """
            )
            self.assertIsNone(cur.fetchone())
            cur.execute("SELECT to_regprocedure('public.ptt_meta_lead_timezone(uuid,uuid,text,text)')")
            self.assertIsNone(cur.fetchone()[0])
        _apply_sql(conn, UP)
        _apply_sql(conn, UP)
        with conn.cursor() as cur:
            for table in ("meta_quality_definitions", "meta_lead_quality_snapshots", "meta_revenue_attribution"):
                cur.execute(
                    "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = %s",
                    (table,),
                )
                flags = cur.fetchone()
                self.assertTrue(flags[0] and flags[1], table)
                cur.execute(
                    """
                    SELECT pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)
                      FROM pg_policy WHERE polrelid = %s::regclass
                    """,
                    (table,),
                )
                using, check = cur.fetchone()
                self.assertIn("app.tenant_id", using)
                self.assertIn("app.tenant_id", check)
            cur.execute(
                """
                SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'daily_performance' AND column_name = 'leads_qualified'
                """
            )
            self.assertIsNotNone(cur.fetchone())
            cur.execute("SELECT to_regprocedure('public.ptt_meta_lead_timezone(uuid,uuid,text,text)')")
            self.assertIsNotNone(cur.fetchone()[0])
            with self.assertRaises(Exception):
                cur.execute(
                    """
                    INSERT INTO meta_quality_definitions (tenant_id, client_id, min_lead_score)
                    VALUES (%s::uuid, %s::uuid, 80)
                    """,
                    (TENANT_A, CLIENT_B),
                )

    def _insert_lead(self, lead_id: int, client: str, created: datetime, score: str | None, status: str = "new") -> None:
        meta = {} if score is None else {"lead_score": score}
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO crm_leads (
                    sqlite_lead_id, full_name, phone, email, status, source, agency_client_id,
                    channel, meta_json, received_at, created_at
                ) VALUES (%s, %s, '', '', %s, 'facebook', %s::uuid, 'meta', %s::jsonb, %s, %s)
                ON CONFLICT (sqlite_lead_id) DO UPDATE
                  SET meta_json = EXCLUDED.meta_json, received_at = EXCLUDED.received_at,
                      created_at = EXCLUDED.created_at, status = EXCLUDED.status,
                      agency_client_id = EXCLUDED.agency_client_id
                """,
                (lead_id, f"L{lead_id}", status, client, json.dumps(meta), created, created),
            )

    def _attr(
        self,
        tenant: str,
        client: str,
        lead_id: int,
        created: datetime,
        method: str = "utm_id",
        campaign: str = "camp-1",
    ) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_lead_attribution (
                    tenant_id, client_id, lead_id, lead_created_at, campaign_id, adset_id, ad_id,
                    match_method, match_level
                ) VALUES (%s::uuid, %s::uuid, %s, %s, %s, 'adset-1', 'ad-1', %s, 'ad')
                ON CONFLICT (tenant_id, lead_id) DO UPDATE
                  SET match_method = EXCLUDED.match_method, client_id = EXCLUDED.client_id,
                      campaign_id = EXCLUDED.campaign_id
                """,
                (tenant, client, lead_id, created, campaign, method),
            )

    def _perf(self, client: str, tenant: str, day, level: str, campaign: str, adset: str, ad: str, spend: float) -> None:
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO daily_performance (
                    client_id, tenant_id, channel, external_campaign_id, external_campaign_name,
                    performance_date, spend, conversion_value, conversion_value_platform,
                    insight_level, external_adset_id, external_ad_id, currency
                ) VALUES (
                    %s::uuid, %s::uuid, 'meta', %s, 'Camp', %s, %s, 0, 11, %s, %s, %s, 'VND'
                )
                """,
                (client, tenant, campaign, day, spend, level, adset, ad),
            )

    def test_quality_snapshot_cpql_k0_flag_and_tenants(self) -> None:
        self._enable_jobs()
        now = datetime.now(timezone.utc)
        young = now - timedelta(days=6)
        mature = now - timedelta(days=7, minutes=1)
        day = self._hcm_day(mature)
        self._insert_lead(41001, CLIENT_A, young, "90")
        self._insert_lead(41002, CLIENT_A, mature, "80")
        self._insert_lead(41003, CLIENT_A, mature, "79")
        self._insert_lead(41004, CLIENT_A, mature, None)
        self._insert_lead(41005, CLIENT_B, mature, "95")
        self._attr(TENANT_A, CLIENT_A, 41001, young)
        self._attr(TENANT_A, CLIENT_A, 41002, mature)
        self._attr(TENANT_A, CLIENT_A, 41003, mature)
        self._attr(TENANT_B, CLIENT_B, 41005, mature)
        self._perf(CLIENT_A, TENANT_A, day, "campaign", "camp-1", "", "", 160)
        self._perf(CLIENT_A, TENANT_A, day, "adset", "camp-1", "adset-1", "", 160)
        self._perf(CLIENT_A, TENANT_A, day, "ad", "camp-1", "adset-1", "ad-1", 160)
        self._perf(CLIENT_B, TENANT_B, day, "campaign", "camp-1", "", "", 50)

        from ptt_meta.lead_quality import cpql_report, run_lead_quality

        os.environ.pop("PTT_META_AGENT_CRM_CPQL_ENABLED", None)
        skipped = run_lead_quality(tenant_id=TENANT_A, now=now)
        self.assertEqual(skipped.get("reason"), "crm_cpql_disabled")
        os.environ["PTT_META_AGENT_CRM_CPQL_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_KILL_K0"] = "1"
        blocked = run_lead_quality(tenant_id=TENANT_A, now=now)
        self.assertEqual(blocked.get("reason"), "k0_engaged")
        os.environ.pop("PTT_META_AGENT_KILL_K0", None)

        first = run_lead_quality(tenant_id=TENANT_A, now=now)
        self.assertGreaterEqual(first["captured"], 3)
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT lead_id FROM meta_lead_quality_snapshots WHERE tenant_id = %s::uuid ORDER BY lead_id",
                (TENANT_A,),
            )
            captured = [row[0] for row in cur.fetchall()]
            self.assertNotIn(41001, captured)
            self.assertIn(41002, captured)
            cur.execute(
                "SELECT is_qualified, score_missing FROM meta_lead_quality_snapshots WHERE tenant_id = %s::uuid AND lead_id = 41004",
                (TENANT_A,),
            )
            missing = cur.fetchone()
            self.assertFalse(missing[0])
            self.assertTrue(missing[1])
            cur.execute(
                "UPDATE crm_leads SET meta_json = jsonb_set(meta_json, '{lead_score}', '\"10\"') WHERE sqlite_lead_id = 41002"
            )
        second = run_lead_quality(tenant_id=TENANT_A, now=now)
        self.assertEqual(second["already_captured"], first["captured"])
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT lead_score FROM meta_lead_quality_snapshots WHERE tenant_id = %s::uuid AND lead_id = 41002",
                (TENANT_A,),
            )
            self.assertEqual(float(cur.fetchone()[0]), 80)
            cur.execute(
                """
                SELECT leads_qualified FROM daily_performance
                 WHERE client_id = %s::uuid AND insight_level = 'ad' AND external_ad_id = 'ad-1'
                """,
                (CLIENT_A,),
            )
            self.assertEqual(int(cur.fetchone()[0]), 1)
        run_lead_quality(tenant_id=TENANT_A, now=now)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT leads_qualified FROM daily_performance
                 WHERE client_id = %s::uuid AND COALESCE(insight_level, 'campaign') IN ('campaign', '')
                   AND external_campaign_id = 'camp-1'
                """,
                (CLIENT_A,),
            )
            self.assertEqual(int(cur.fetchone()[0]), 1)
        report = cpql_report(
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            date_from=self._hcm_day(now - timedelta(days=8)),
            date_to=self._hcm_day(now + timedelta(days=1)),
            level="campaign",
            now=now,
        )
        camp = next(item for item in report["objects"] if item["object_id"] == "camp-1")
        self.assertEqual(camp["leads_qualified"], 1)
        self.assertEqual(camp["cpql"], 160)
        self.assertGreaterEqual(camp["leads_qualified_provisional"], 1)
        empty = cpql_report(tenant_id=TENANT_B, client_id=CLIENT_B, date_from=day, date_to=day, level="ad", now=now)
        run_lead_quality(tenant_id=TENANT_B, now=now)
        report_b = cpql_report(tenant_id=TENANT_B, client_id=CLIENT_B, date_from=day, date_to=day, level="campaign", now=now)
        camp_b = next(item for item in report_b["objects"] if item["object_id"] == "camp-1")
        self.assertEqual(camp_b["leads_qualified"], 1)
        self.assertEqual(camp_b["cpql"], 50)

        app = _connect(self.url, user=APP, password="gd4-test")
        app.autocommit = True
        with app.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, false)", (TENANT_A,))
            cur.execute("SELECT COUNT(*) FROM meta_lead_quality_snapshots WHERE tenant_id = %s::uuid", (TENANT_B,))
            self.assertEqual(int(cur.fetchone()[0]), 0)
        app.close()
        self.assertTrue(empty["ok"])

    def test_rule_score_write_and_no_overwrite(self) -> None:
        self._enable_jobs()
        now = datetime.now(timezone.utc)
        self._insert_lead(42001, CLIENT_A, now, None)
        self._insert_lead(42002, CLIENT_A, now, "77")
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE crm_leads SET meta_json = meta_json || '{\"score\": 12, \"score_stub\": true}'::jsonb WHERE sqlite_lead_id = 42001"
            )
        from ptt_meta.lead_rule_score import run_rule_score

        os.environ.pop("PTT_META_AGENT_CRM_RULE_SCORE_ENABLED", None)
        skipped = run_rule_score(tenant_id=TENANT_A, lead_id=42001)
        self.assertEqual(skipped.get("reason"), "crm_rule_score_disabled")
        os.environ["PTT_META_AGENT_CRM_RULE_SCORE_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_KILL_K0"] = "1"
        blocked = run_rule_score(tenant_id=TENANT_A, lead_id=42001)
        self.assertEqual(blocked.get("reason"), "k0_engaged")
        os.environ.pop("PTT_META_AGENT_KILL_K0", None)
        written = run_rule_score(tenant_id=TENANT_A, lead_id=42001)
        self.assertEqual(written["written"], 1)
        kept = run_rule_score(tenant_id=TENANT_A, lead_id=42002)
        self.assertEqual(kept["skipped_existing"], 1)
        backfill = run_rule_score(tenant_id=TENANT_A, backfill=True, limit=50)
        again = run_rule_score(tenant_id=TENANT_A, backfill=True, limit=50)
        self.assertEqual(again["written"], 0)
        with self.admin.cursor() as cur:
            cur.execute("SELECT meta_json FROM crm_leads WHERE sqlite_lead_id = 42001")
            meta = cur.fetchone()[0]
            self.assertIn("lead_score", meta)
            self.assertEqual(meta.get("score"), 12)
            cur.execute("SELECT meta_json->>'lead_score' FROM crm_leads WHERE sqlite_lead_id = 42002")
            self.assertEqual(cur.fetchone()[0], "77")
        other = run_rule_score(tenant_id=TENANT_B, lead_id=42001)
        self.assertEqual(other["missing_lead"], 1)
        self.assertGreaterEqual(backfill["examined"], 0)

    def test_revenue_rules_write_and_freeze(self) -> None:
        self._enable_jobs()
        now = datetime.now(timezone.utc)
        created = now - timedelta(days=10)
        old = now - timedelta(days=91)
        day = self._hcm_day(created)
        self._insert_lead(43001, CLIENT_A, created, "80", status="trien_khai")
        self._insert_lead(43002, CLIENT_A, created, "80", status="chot")
        self._insert_lead(43003, CLIENT_A, created, "80", status="chot")
        self._insert_lead(43004, CLIENT_A, created, "80", status="chot")
        self._insert_lead(43005, CLIENT_A, old, "80", status="chot")
        self._insert_lead(43006, CLIENT_B, created, "80", status="chot")
        for lead_id, tenant, client in (
            (43001, TENANT_A, CLIENT_A),
            (43002, TENANT_A, CLIENT_A),
            (43003, TENANT_A, CLIENT_A),
            (43005, TENANT_A, CLIENT_A),
            (43006, TENANT_B, CLIENT_B),
        ):
            self._attr(tenant, client, lead_id, created if lead_id != 43005 else old)
        self._attr(TENANT_A, CLIENT_A, 43004, created, method="unmatched")
        self._perf(CLIENT_A, TENANT_A, day, "campaign", "camp-1", "", "", 100)
        self._perf(CLIENT_A, TENANT_A, day, "adset", "camp-1", "adset-1", "", 100)
        self._perf(CLIENT_A, TENANT_A, day, "ad", "camp-1", "adset-1", "ad-1", 100)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO daily_performance (
                    client_id, tenant_id, channel, external_campaign_id, performance_date,
                    spend, conversion_value, insight_level, currency
                ) VALUES (%s::uuid, %s::uuid, 'zalo', 'camp-zalo', %s, 10, 40, 'campaign', 'VND')
                """,
                (CLIENT_A, TENANT_A, day),
            )
            cur.execute("INSERT INTO crm_customers (name) VALUES ('fixture') RETURNING id")
            customer_id = cur.fetchone()[0]
            cur.execute(
                """
                INSERT INTO crm_cases (customer_id, pipeline_stage, deal_value_vnd, stage_entered_at)
                VALUES (%s, 'chot', 0, %s) RETURNING id
                """,
                (customer_id, created),
            )
            case_id = cur.fetchone()[0]
            cur.execute("UPDATE crm_leads SET converted_case_id = %s, status = 'trien_khai' WHERE sqlite_lead_id = 43001", (case_id,))
            cur.execute(
                """
                INSERT INTO crm_contracts (customer_id, lead_id, status, amount_vnd, billing_type, case_id)
                VALUES (%s, 43001, 'active', 250, 'one_off', %s),
                       (%s, 43001, 'draft', 999, 'one_off', %s)
                """,
                (customer_id, case_id, customer_id, case_id),
            )
            cur.execute(
                "UPDATE crm_leads SET meta_json = meta_json || '{\"deal_value_vnd\": 80}'::jsonb WHERE sqlite_lead_id = 43002"
            )
            cur.execute(
                """
                INSERT INTO crm_cases (customer_id, pipeline_stage, deal_value_vnd, stage_entered_at)
                VALUES (%s, 'chot', 120, %s) RETURNING id
                """,
                (customer_id, created),
            )
            case2 = cur.fetchone()[0]
            cur.execute("UPDATE crm_leads SET converted_case_id = %s WHERE sqlite_lead_id = 43003", (case2,))
            cur.execute(
                "UPDATE crm_leads SET meta_json = meta_json || '{\"deal_value_vnd\": 70}'::jsonb WHERE sqlite_lead_id IN (43004, 43005, 43006)"
            )
            cur.execute(
                """
                INSERT INTO crm_contracts (customer_id, lead_id, status, amount_vnd, agency_client_id)
                VALUES (%s, NULL, 'active', 15, %s)
                """,
                (customer_id, CLIENT_A),
            )

        from ptt_meta.revenue_attribution import run_revenue_sync

        os.environ["PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED"] = "1"
        os.environ.pop("PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED", None)
        skipped = run_revenue_sync(tenant_id=TENANT_A, now=now)
        self.assertEqual(skipped.get("reason"), "value_split_disabled")
        os.environ["PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED"] = "1"
        os.environ.pop("PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED", None)
        off = run_revenue_sync(tenant_id=TENANT_A, now=now)
        self.assertEqual(off.get("reason"), "crm_revenue_sync_disabled")
        os.environ["PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_KILL_K0"] = "1"
        blocked = run_revenue_sync(tenant_id=TENANT_A, now=now)
        self.assertEqual(blocked.get("reason"), "k0_engaged")
        os.environ.pop("PTT_META_AGENT_KILL_K0", None)

        first = run_revenue_sync(tenant_id=TENANT_A, now=now)
        self.assertGreaterEqual(first["contract_without_lead"], 1)
        self.assertGreaterEqual(first["unmatched_ad"], 1)
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT amount_vnd, source_type, status FROM meta_revenue_attribution WHERE tenant_id = %s::uuid AND lead_id = 43001",
                (TENANT_A,),
            )
            row = cur.fetchone()
            self.assertEqual(float(row[0]), 250)
            self.assertEqual(row[1], "contract")
            cur.execute(
                "SELECT amount_vnd, source_type FROM meta_revenue_attribution WHERE tenant_id = %s::uuid AND lead_id = 43002",
                (TENANT_A,),
            )
            lead_meta = cur.fetchone()
            self.assertEqual(lead_meta[1], "lead_meta")
            self.assertEqual(float(lead_meta[0]), 80)
            cur.execute(
                "SELECT amount_vnd, source_type FROM meta_revenue_attribution WHERE tenant_id = %s::uuid AND lead_id = 43003",
                (TENANT_A,),
            )
            case_row = cur.fetchone()
            self.assertEqual(case_row[1], "case")
            self.assertEqual(float(case_row[0]), 120)
            cur.execute(
                "SELECT status FROM meta_revenue_attribution WHERE tenant_id = %s::uuid AND lead_id = 43004",
                (TENANT_A,),
            )
            self.assertEqual(cur.fetchone()[0], "unmatched_ad")
            cur.execute(
                """
                SELECT conversion_value, conversion_value_platform FROM daily_performance
                 WHERE client_id = %s::uuid AND channel = 'meta' AND insight_level = 'ad' AND external_ad_id = 'ad-1'
                """,
                (CLIENT_A,),
            )
            written = cur.fetchone()
            self.assertEqual(float(written[0]), 450)
            self.assertEqual(float(written[1]), 11)
            cur.execute(
                "SELECT conversion_value FROM daily_performance WHERE client_id = %s::uuid AND channel = 'zalo'",
                (CLIENT_A,),
            )
            self.assertEqual(float(cur.fetchone()[0]), 40)
            cur.execute("UPDATE crm_contracts SET status = 'cancelled' WHERE lead_id = 43001 AND status = 'active'")
        second = run_revenue_sync(tenant_id=TENANT_A, now=now)
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT amount_vnd, reason FROM meta_revenue_attribution WHERE tenant_id = %s::uuid AND lead_id = 43001",
                (TENANT_A,),
            )
            cancelled = cur.fetchone()
            self.assertEqual(float(cancelled[0]), 0)
            self.assertEqual(cancelled[1], "no_active_contract")
            cur.execute(
                """
                SELECT conversion_value FROM daily_performance
                 WHERE client_id = %s::uuid AND channel = 'meta' AND insight_level = 'ad' AND external_ad_id = 'ad-1'
                """,
                (CLIENT_A,),
            )
            self.assertEqual(float(cur.fetchone()[0]), 200)
            cur.execute(
                "SELECT status FROM meta_revenue_attribution WHERE tenant_id = %s::uuid AND lead_id = 43005",
                (TENANT_A,),
            )
            frozen = cur.fetchone()
            self.assertEqual(frozen[0], "frozen")
        third = run_revenue_sync(tenant_id=TENANT_A, now=now)
        self.assertEqual(third["revenue_written"], second["revenue_written"])
        other = run_revenue_sync(tenant_id=TENANT_B, now=now)
        self.assertTrue(other["ok"])
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT COUNT(*) FROM meta_revenue_attribution WHERE tenant_id = %s::uuid AND lead_id = 43001",
                (TENANT_B,),
            )
            self.assertEqual(int(cur.fetchone()[0]), 0)

    def test_zz_definition_rollup_empty_cpql_and_mature_window(self) -> None:
        self._enable_jobs()
        now = datetime.now(timezone.utc)
        mature = now - timedelta(days=7, minutes=1)
        day = self._hcm_day(mature)
        self._insert_lead(44001, CLIENT_A, mature, "85")
        self._attr(TENANT_A, CLIENT_A, 44001, mature, campaign="camp-def")
        self._perf(CLIENT_A, TENANT_A, day, "campaign", "camp-def", "", "", 90)
        self._perf(CLIENT_A, TENANT_A, day, "adset", "camp-def", "adset-1", "", 90)
        self._perf(CLIENT_A, TENANT_A, day, "ad", "camp-def", "adset-1", "ad-1", 90)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_quality_definitions (tenant_id, client_id, min_lead_score, maturity_days)
                VALUES (%s::uuid, %s::uuid, 90, 7)
                """,
                (TENANT_A, CLIENT_A),
            )
        from ptt_meta.lead_quality import cpql_report, run_lead_quality

        os.environ["PTT_META_AGENT_CRM_CPQL_ENABLED"] = "1"
        run_lead_quality(tenant_id=TENANT_A, now=now)
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT is_qualified, min_lead_score_used FROM meta_lead_quality_snapshots WHERE tenant_id = %s::uuid AND lead_id = 44001",
                (TENANT_A,),
            )
            snap = cur.fetchone()
            self.assertFalse(snap[0])
            self.assertEqual(int(snap[1]), 90)
            cur.execute(
                """
                SELECT leads_qualified FROM daily_performance
                 WHERE client_id = %s::uuid AND insight_level = 'adset' AND external_adset_id = 'adset-1'
                   AND external_campaign_id = 'camp-def'
                """,
                (CLIENT_A,),
            )
            self.assertEqual(int(cur.fetchone()[0] or 0), 0)
        report = cpql_report(
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            date_from=day,
            date_to=day,
            level="campaign",
            now=now,
        )
        camp = next(item for item in report["objects"] if item["object_id"] == "camp-def")
        self.assertIsNone(camp["cpql"])
        self.assertEqual(camp["cpql_label"], "chưa có lead đạt")

        from ptt_meta.budget_recommend import _mature_kpi_map

        young_day = self._hcm_day(now - timedelta(days=29))
        mature_day = self._hcm_day(now - timedelta(days=30))
        self._perf(CLIENT_A, TENANT_A, young_day, "campaign", "camp-young", "", "", 100)
        self._perf(CLIENT_A, TENANT_A, mature_day, "campaign", "camp-old", "", "", 100)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE daily_performance SET conversion_value = 50
                 WHERE client_id = %s::uuid AND external_campaign_id IN ('camp-young', 'camp-old')
                """,
                (CLIENT_A,),
            )
            from ptt_meta.tenant_scope import tenant_context

            with tenant_context(TENANT_A):
                mature_map = _mature_kpi_map(cur, CLIENT_A, mature_day, self._hcm_day(now))
        self.assertNotIn("camp-young", mature_map)
        self.assertIn("camp-old", mature_map)
        self.assertEqual(mature_map["camp-old"]["roas"], 0.5)
        with self.admin.cursor() as cur:
            cur.execute(
                "DELETE FROM meta_quality_definitions WHERE tenant_id = %s::uuid AND client_id = %s::uuid",
                (TENANT_A, CLIENT_A),
            )

    def test_review_freeze_vnd_tenant_written_and_maps(self) -> None:
        self._enable_jobs()
        os.environ["PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_CRM_CPQL_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED"] = "1"
        now = datetime(2026, 12, 30, 10, 0, tzinfo=timezone.utc)
        created = datetime(2026, 10, 1, 2, 0, tzinfo=timezone.utc)
        before = datetime(2026, 9, 30, 2, 0, tzinfo=timezone.utc)
        after = datetime(2026, 10, 2, 2, 0, tzinfo=timezone.utc)
        self._insert_lead(45001, CLIENT_A, created, "80", status="chot")
        self._insert_lead(45002, CLIENT_A, before, "80", status="chot")
        self._insert_lead(45003, CLIENT_A, after, "80", status="chot")
        self._attr(TENANT_A, CLIENT_A, 45001, created, campaign="camp-freeze")
        self._attr(TENANT_A, CLIENT_A, 45002, before, campaign="camp-before")
        self._attr(TENANT_A, CLIENT_A, 45003, after, campaign="camp-after")
        with self.admin.cursor() as cur:
            cur.execute("INSERT INTO crm_customers (name) VALUES ('freeze') RETURNING id")
            customer_id = cur.fetchone()[0]
            cur.execute(
                """
                INSERT INTO crm_contracts (customer_id, lead_id, status, amount_vnd, agency_client_id)
                VALUES (%s, 45001, 'active', 5000000, %s),
                       (%s, 45002, 'active', 1000, %s),
                       (%s, 45003, 'active', 2000, %s)
                """,
                (customer_id, CLIENT_A, customer_id, CLIENT_A, customer_id, CLIENT_A),
            )
            for day, camp, value in (
                (created.date(), "camp-freeze", 5000000),
                (before.date(), "camp-before", 1000),
                (after.date(), "camp-after", 0),
            ):
                cur.execute(
                    """
                    INSERT INTO daily_performance (
                        client_id, tenant_id, channel, external_campaign_id, performance_date,
                        spend, conversion_value, insight_level, currency
                    ) VALUES
                      (%s::uuid, %s::uuid, 'meta', %s, %s, 10, %s, 'campaign', 'VND'),
                      (%s::uuid, %s::uuid, 'meta', %s, %s, 10, %s, 'adset', 'VND'),
                      (%s::uuid, %s::uuid, 'meta', %s, %s, 10, %s, 'ad', 'VND')
                    """,
                    (
                        CLIENT_A, TENANT_A, camp, day, value,
                        CLIENT_A, TENANT_A, camp, day, value,
                        CLIENT_A, TENANT_A, camp, day, value,
                    ),
                )
            cur.execute(
                """
                UPDATE daily_performance
                   SET external_adset_id = 'adset-1', external_ad_id = CASE WHEN insight_level = 'ad' THEN 'ad-1' ELSE '' END
                 WHERE client_id = %s::uuid AND external_campaign_id IN ('camp-freeze', 'camp-before', 'camp-after')
                """,
                (CLIENT_A,),
            )
            cur.execute(
                """
                INSERT INTO daily_performance (
                    client_id, tenant_id, channel, external_campaign_id, performance_date,
                    spend, conversion_value, insight_level, currency
                ) VALUES (%s::uuid, %s::uuid, 'meta', 'camp-usd', %s, 10, 999, 'campaign', 'USD')
                """,
                (CLIENT_A, TENANT_A, created.date()),
            )
        from ptt_meta.revenue_attribution import run_revenue_sync

        with self.admin.cursor() as cur:
            cur.execute(
                "DELETE FROM crm_contracts WHERE lead_id IS NULL AND agency_client_id = %s",
                (CLIENT_A,),
            )
        tenant_a_before = run_revenue_sync(tenant_id=TENANT_A, now=now)
        self.assertEqual(tenant_a_before["contract_without_lead"], 0)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO crm_contracts (customer_id, lead_id, status, amount_vnd, agency_client_id)
                VALUES (%s, NULL, 'active', 77, %s)
                """,
                (customer_id, CLIENT_B),
            )
        first = run_revenue_sync(tenant_id=TENANT_A, now=now)
        self.assertEqual(first["contract_without_lead"], 0)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT conversion_value FROM daily_performance
                 WHERE client_id = %s::uuid AND channel = 'meta' AND insight_level = 'campaign'
                   AND external_campaign_id = 'camp-freeze'
                """,
                (CLIENT_A,),
            )
            self.assertEqual(float(cur.fetchone()[0]), 5000000)
            cur.execute(
                """
                SELECT conversion_value FROM daily_performance
                 WHERE client_id = %s::uuid AND external_campaign_id = 'camp-before' AND insight_level = 'campaign'
                """,
                (CLIENT_A,),
            )
            self.assertEqual(float(cur.fetchone()[0]), 1000)
            cur.execute(
                """
                SELECT status FROM meta_revenue_attribution
                 WHERE tenant_id = %s::uuid AND lead_id = 45002
                """,
                (TENANT_A,),
            )
            self.assertEqual(cur.fetchone()[0], "frozen")
            cur.execute(
                """
                SELECT conversion_value FROM daily_performance
                 WHERE client_id = %s::uuid AND external_campaign_id = 'camp-after' AND insight_level = 'campaign'
                """,
                (CLIENT_A,),
            )
            self.assertEqual(float(cur.fetchone()[0]), 2000)
            cur.execute(
                """
                SELECT conversion_value FROM daily_performance
                 WHERE client_id = %s::uuid AND external_campaign_id = 'camp-usd'
                """,
                (CLIENT_A,),
            )
            self.assertEqual(float(cur.fetchone()[0]), 999)

        other = run_revenue_sync(tenant_id=TENANT_B, now=now)
        self.assertGreaterEqual(other["contract_without_lead"], 1)

        lead_created = datetime(2026, 12, 10, 19, 0, tzinfo=timezone.utc)
        self._insert_lead(45010, CLIENT_A, lead_created, "90", status="chot")
        self._attr(TENANT_A, CLIENT_A, 45010, lead_created, campaign="camp-one")
        with self.admin.cursor() as cur:
            cur.execute("INSERT INTO crm_customers (name) VALUES ('one') RETURNING id")
            one_customer = cur.fetchone()[0]
            cur.execute(
                """
                INSERT INTO crm_contracts (customer_id, lead_id, status, amount_vnd, agency_client_id)
                VALUES (%s, 45010, 'active', 10000000, %s)
                """,
                (one_customer, CLIENT_A),
            )
            for level, adset, ad in (("campaign", "", ""), ("adset", "adset-1", ""), ("ad", "adset-1", "ad-1")):
                cur.execute(
                    """
                    INSERT INTO daily_performance (
                        client_id, tenant_id, channel, external_campaign_id, performance_date,
                        spend, conversion_value, insight_level, external_adset_id, external_ad_id, currency
                    ) VALUES (%s::uuid, %s::uuid, 'meta', 'camp-one', %s, 20, 0, %s, %s, %s, 'VND')
                    """,
                    (CLIENT_A, TENANT_A, self._hcm_day(lead_created), level, adset, ad),
                )
            cur.execute("SET TIME ZONE 'Asia/Ho_Chi_Minh'")
            cur.execute(
                """
                SELECT (COALESCE(l.received_at, l.created_at)
                        AT TIME ZONE ptt_meta_lead_timezone(c.tenant_id, l.agency_client_id, 'camp-one'))::date
                  FROM crm_leads l
                  JOIN clients c ON c.id = l.agency_client_id
                 WHERE l.sqlite_lead_id = 45010
                """
            )
            sql_day = cur.fetchone()[0]
            cur.execute("SET TIME ZONE 'UTC'")
        from ptt_meta.crm_kpi_common import lead_calendar_date

        self.assertEqual(str(sql_day), "2026-12-11")
        self.assertEqual(lead_calendar_date(lead_created, "Asia/Ho_Chi_Minh").isoformat(), "2026-12-11")
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE crm_leads SET is_duplicate = TRUE WHERE agency_client_id = %s::uuid AND sqlite_lead_id <> 45010",
                (CLIENT_A,),
            )
            cur.execute(
                "DELETE FROM meta_revenue_attribution WHERE tenant_id = %s::uuid AND lead_id <> 45010",
                (TENANT_A,),
            )
        written = run_revenue_sync(
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            now=datetime(2027, 1, 15, 10, 0, tzinfo=timezone.utc),
        )
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT conversion_value FROM daily_performance
                 WHERE client_id = %s::uuid AND external_campaign_id = 'camp-one' AND insight_level = 'campaign'
                """,
                (CLIENT_A,),
            )
            self.assertEqual(float(cur.fetchone()[0]), 10000000)
        self.assertEqual(written["revenue_written"], 10000000)
        self.assertEqual(written["revenue_written"], written["revenue_computed"])
        self.assertEqual(written["revenue_written_by_level"]["ad"], 10000000)

        from ptt_meta.budget_recommend import _mature_cpql_map, _mature_kpi_map
        from ptt_meta.tenant_scope import tenant_context

        old_day = datetime(2026, 10, 1, tzinfo=timezone.utc).date()
        window_from = datetime(2026, 12, 1, tzinfo=timezone.utc).date()
        window_to = datetime(2026, 12, 20, tzinfo=timezone.utc).date()
        self._perf(CLIENT_B, TENANT_B, old_day, "campaign", "camp-b-mature", "", "", 80)
        self._perf(CLIENT_A, TENANT_A, old_day, "campaign", "camp-a-out", "", "", 80)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                UPDATE daily_performance SET conversion_value = 40, leads_qualified = 2
                 WHERE external_campaign_id IN ('camp-b-mature', 'camp-a-out')
                """
            )
            with tenant_context(TENANT_A):
                mature = _mature_kpi_map(cur, None, window_from, window_to, split_on=True)
                mature_cpql = _mature_cpql_map(cur, None, window_from, window_to)
        self.assertNotIn("camp-b-mature", mature)
        self.assertNotIn("camp-a-out", mature)
        self.assertNotIn("camp-b-mature", mature_cpql)
        self.assertNotIn("camp-a-out", mature_cpql)

        kpi_day = datetime(2026, 12, 1, tzinfo=timezone.utc).date()
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO daily_performance (
                    client_id, tenant_id, channel, external_campaign_id, performance_date,
                    spend, conversion_value, insight_level, external_adset_id, external_ad_id,
                    currency, leads_qualified
                ) VALUES
                  (%s::uuid, %s::uuid, 'meta', 'camp-kpi', %s, 1000, 0, 'adset', 'adset-kpi', '', 'VND', 2),
                  (%s::uuid, %s::uuid, 'meta', 'camp-kpi', %s, 600, 0, 'ad', 'adset-kpi', 'ad-kpi', 'VND', 0)
                """,
                (CLIENT_A, TENANT_A, kpi_day, CLIENT_A, TENANT_A, kpi_day),
            )
        from ptt_jobs.db import pg_connection
        from ptt_meta.agent_loop import _attach_crm_kpi

        os.environ["DATABASE_URL"] = self.url
        loaded = {"objects": [{"id": "adset-kpi", "level": "adset"}]}
        with pg_connection() as conn:
            _attach_crm_kpi(conn, loaded, tenant_id=TENANT_A, client_id=CLIENT_A)
        self.assertEqual(loaded["objects"][0]["cpql"], 500)

        from ptt_meta.lead_quality import cpql_report

        young = datetime(2026, 12, 28, 10, 0, tzinfo=timezone.utc)
        mature_lead = datetime(2026, 12, 20, 10, 0, tzinfo=timezone.utc)
        self._insert_lead(45020, CLIENT_A, mature_lead, "85")
        self._insert_lead(45021, CLIENT_A, young, "85")
        self._attr(TENANT_A, CLIENT_A, 45020, mature_lead, campaign="camp-def2")
        self._attr(TENANT_A, CLIENT_A, 45021, young, campaign="camp-def2")
        self._perf(CLIENT_A, TENANT_A, self._hcm_day(mature_lead), "campaign", "camp-def2", "", "", 160)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_quality_definitions (tenant_id, client_id, min_lead_score, maturity_days)
                VALUES (%s::uuid, %s::uuid, 90, 7)
                """,
                (TENANT_A, CLIENT_A),
            )
        report = cpql_report(
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            date_from=self._hcm_day(mature_lead),
            date_to=self._hcm_day(young),
            level="campaign",
            now=datetime(2026, 12, 30, 10, 0, tzinfo=timezone.utc),
        )
        camp = next(item for item in report["objects"] if item["object_id"] == "camp-def2")
        self.assertEqual(camp["leads_qualified_provisional"], 0)
        with self.admin.cursor() as cur:
            cur.execute(
                "DELETE FROM meta_quality_definitions WHERE tenant_id = %s::uuid AND client_id = %s::uuid",
                (TENANT_A, CLIENT_A),
            )
        report_default = cpql_report(
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            date_from=self._hcm_day(mature_lead),
            date_to=self._hcm_day(young),
            level="campaign",
            now=datetime(2026, 12, 30, 10, 0, tzinfo=timezone.utc),
        )
        camp_default = next(item for item in report_default["objects"] if item["object_id"] == "camp-def2")
        self.assertGreaterEqual(camp_default["leads_qualified_provisional"], 1)
        self.assertEqual(
            camp_default["cpql_provisional"],
            round(160 / (camp_default["leads_qualified"] + camp_default["leads_qualified_provisional"]), 2),
        )

    def test_zzz_lead_timezone_account_fallback_and_count(self) -> None:
        self._enable_jobs()
        stamp = datetime(2026, 12, 10, 19, 0, tzinfo=timezone.utc)
        self._insert_lead(47001, CLIENT_A, stamp, "90", status="chot")
        self._insert_lead(47002, CLIENT_B, stamp, "90", status="chot")
        self._attr(TENANT_A, CLIENT_A, 47001, stamp, campaign="camp-tz")
        self._attr(TENANT_B, CLIENT_B, 47002, stamp, campaign="camp-tz-b")
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO client_channel_accounts (
                    client_id, channel, external_account_id, status, timezone_name, tenant_id
                ) VALUES
                  (%s::uuid, 'meta', 'act_tz_a', 'active', 'Asia/Ho_Chi_Minh', %s::uuid),
                  (%s::uuid, 'meta', 'act_tz_b', 'active', 'America/Los_Angeles', %s::uuid)
                ON CONFLICT (client_id, channel, external_account_id) DO UPDATE
                  SET timezone_name = EXCLUDED.timezone_name
                """,
                (CLIENT_A, TENANT_A, CLIENT_B, TENANT_B),
            )
            cur.execute(
                "SELECT ptt_meta_lead_timezone(%s::uuid, %s::uuid, 'camp-tz')",
                (TENANT_A, CLIENT_A),
            )
            self.assertEqual(cur.fetchone()[0], "Asia/Ho_Chi_Minh")
            cur.execute(
                "SELECT ptt_meta_lead_timezone(%s::uuid, %s::uuid, 'camp-tz-b')",
                (TENANT_B, CLIENT_B),
            )
            self.assertEqual(cur.fetchone()[0], "America/Los_Angeles")
            cur.execute(
                """
                SELECT (COALESCE(received_at, created_at)
                        AT TIME ZONE ptt_meta_lead_timezone(%s::uuid, %s::uuid, 'camp-tz'))::date
                  FROM crm_leads WHERE sqlite_lead_id = 47001
                """,
                (TENANT_A, CLIENT_A),
            )
            self.assertEqual(str(cur.fetchone()[0]), "2026-12-11")
            cur.execute(
                """
                SELECT (COALESCE(received_at, created_at)
                        AT TIME ZONE ptt_meta_lead_timezone(%s::uuid, %s::uuid, 'camp-tz-b'))::date
                  FROM crm_leads WHERE sqlite_lead_id = 47002
                """,
                (TENANT_B, CLIENT_B),
            )
            self.assertEqual(str(cur.fetchone()[0]), "2026-12-10")
            cur.execute(
                "UPDATE client_channel_accounts SET timezone_name = 'Not/AZone' WHERE client_id = %s::uuid",
                (CLIENT_A,),
            )
            cur.execute(
                "SELECT ptt_meta_lead_timezone(%s::uuid, %s::uuid, NULL)",
                (TENANT_A, CLIENT_A),
            )
            self.assertEqual(cur.fetchone()[0], "Asia/Ho_Chi_Minh")
            cur.execute(
                "UPDATE client_channel_accounts SET timezone_name = '' WHERE client_id = %s::uuid",
                (CLIENT_A,),
            )
            cur.execute(
                "SELECT ptt_meta_lead_timezone(%s::uuid, %s::uuid, NULL)",
                (TENANT_A, CLIENT_A),
            )
            self.assertEqual(cur.fetchone()[0], "Asia/Ho_Chi_Minh")
            cur.execute(
                "SELECT ptt_meta_lead_timezone(%s::uuid, %s::uuid, 'camp-tz-b')",
                (TENANT_B, CLIENT_B),
            )
            self.assertEqual(cur.fetchone()[0], "America/Los_Angeles")
            cur.execute(
                "UPDATE client_channel_accounts SET timezone_name = 'Asia/Ho_Chi_Minh' WHERE client_id = %s::uuid",
                (CLIENT_A,),
            )
            cur.execute("INSERT INTO crm_customers (name) VALUES ('tz') RETURNING id")
            customer_id = cur.fetchone()[0]
            cur.execute(
                """
                INSERT INTO crm_contracts (customer_id, lead_id, status, amount_vnd, agency_client_id)
                VALUES (%s, 47001, 'active', 3000000, %s)
                """,
                (customer_id, CLIENT_A),
            )
            for level, adset, ad in (("campaign", "", ""), ("adset", "adset-1", ""), ("ad", "adset-1", "ad-1")):
                cur.execute(
                    """
                    INSERT INTO daily_performance (
                        client_id, tenant_id, channel, external_campaign_id, performance_date,
                        spend, conversion_value, insight_level, external_adset_id, external_ad_id, currency
                    ) VALUES (%s::uuid, %s::uuid, 'meta', 'camp-tz', '2026-12-11', 30, 0, %s, %s, %s, 'VND')
                    """,
                    (CLIENT_A, TENANT_A, level, adset, ad),
                )
            cur.execute(
                "UPDATE crm_leads SET campaign_id = 'camp-tz' WHERE sqlite_lead_id = 47001"
            )

        from ptt_meta.lead_attribution import coverage_report
        from ptt_meta.lead_quality import cpql_report, run_lead_quality
        from ptt_meta.revenue_attribution import run_revenue_sync
        from ptt_meta.insights_sync import count_crm_leads

        os.environ["PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_CRM_CPQL_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED"] = "1"
        covered = coverage_report(
            tenant_id=TENANT_A, client_id=CLIENT_A, date_from="2026-12-11", date_to="2026-12-11"
        )
        covered_prev = coverage_report(
            tenant_id=TENANT_A, client_id=CLIENT_A, date_from="2026-12-10", date_to="2026-12-10"
        )
        self.assertGreaterEqual(int(covered.get("lead_ads_total") or 0), 1)
        self.assertEqual(int(covered_prev.get("lead_ads_total") or 0), 0)
        run_lead_quality(tenant_id=TENANT_A, client_id=CLIENT_A, now=datetime(2026, 12, 20, 10, 0, tzinfo=timezone.utc))
        report = cpql_report(
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            date_from="2026-12-11",
            date_to="2026-12-11",
            level="campaign",
            now=datetime(2026, 12, 20, 10, 0, tzinfo=timezone.utc),
        )
        self.assertTrue(any(item["object_id"] == "camp-tz" for item in report["objects"]))
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE crm_leads SET is_duplicate = TRUE WHERE agency_client_id = %s::uuid AND sqlite_lead_id <> 47001",
                (CLIENT_A,),
            )
            cur.execute(
                "DELETE FROM meta_revenue_attribution WHERE tenant_id = %s::uuid AND lead_id <> 47001",
                (TENANT_A,),
            )
        written = run_revenue_sync(
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            now=datetime(2026, 12, 20, 10, 0, tzinfo=timezone.utc),
        )
        self.assertEqual(written["missing_performance_row"], 0)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT conversion_value FROM daily_performance
                 WHERE client_id = %s::uuid AND external_campaign_id = 'camp-tz' AND insight_level = 'campaign'
                """,
                (CLIENT_A,),
            )
            self.assertEqual(float(cur.fetchone()[0]), 3000000)
            cur.execute(
                "SELECT revenue_date FROM meta_revenue_attribution WHERE tenant_id = %s::uuid AND lead_id = 47001",
                (TENANT_A,),
            )
            self.assertEqual(str(cur.fetchone()[0]), "2026-12-11")

        os.environ["DATABASE_URL"] = self.url
        os.environ.pop("PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED", None)
        os.environ.pop("PTT_META_AGENT_CRM_CPQL_ENABLED", None)
        os.environ.pop("PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED", None)
        os.environ.pop("PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED", None)
        self.assertEqual(count_crm_leads(client_id=CLIENT_A, campaign_id="camp-tz", perf_date=stamp.date()), 1)
        os.environ["PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED"] = "1"
        self.assertEqual(
            count_crm_leads(client_id=CLIENT_A, campaign_id="camp-tz", perf_date=datetime(2026, 12, 11).date()),
            1,
        )
        self.assertEqual(count_crm_leads(client_id=CLIENT_A, campaign_id="camp-tz", perf_date=stamp.date()), 0)

        os.environ["PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED"] = "1"
        now = datetime(2026, 12, 30, 10, 0, tzinfo=timezone.utc)
        before = datetime(2026, 9, 30, 16, 0, tzinfo=timezone.utc)
        after = datetime(2026, 9, 30, 18, 0, tzinfo=timezone.utc)
        self._insert_lead(47011, CLIENT_A, before, "80", status="chot")
        self._insert_lead(47012, CLIENT_A, after, "80", status="chot")
        self._attr(TENANT_A, CLIENT_A, 47011, before, campaign="camp-edge-before")
        self._attr(TENANT_A, CLIENT_A, 47012, after, campaign="camp-edge-after")
        with self.admin.cursor() as cur:
            cur.execute("INSERT INTO crm_customers (name) VALUES ('edge') RETURNING id")
            edge_customer = cur.fetchone()[0]
            cur.execute(
                """
                INSERT INTO crm_contracts (customer_id, lead_id, status, amount_vnd, agency_client_id)
                VALUES (%s, 47011, 'active', 111, %s), (%s, 47012, 'active', 222, %s)
                """,
                (edge_customer, CLIENT_A, edge_customer, CLIENT_A),
            )
            cur.execute(
                """
                INSERT INTO daily_performance (
                    client_id, tenant_id, channel, external_campaign_id, performance_date,
                    spend, conversion_value, insight_level, currency
                ) VALUES
                  (%s::uuid, %s::uuid, 'meta', 'camp-edge-before', '2026-09-30', 10, 111, 'campaign', 'VND'),
                  (%s::uuid, %s::uuid, 'meta', 'camp-edge-after', '2026-10-01', 10, 0, 'campaign', 'VND')
                """,
                (CLIENT_A, TENANT_A, CLIENT_A, TENANT_A),
            )
        with self.admin.cursor() as cur:
            cur.execute(
                "UPDATE crm_leads SET is_duplicate = TRUE WHERE agency_client_id = %s::uuid AND sqlite_lead_id NOT IN (47011, 47012)",
                (CLIENT_A,),
            )
            cur.execute(
                "UPDATE crm_leads SET is_duplicate = FALSE WHERE sqlite_lead_id IN (47011, 47012)"
            )
        run_revenue_sync(tenant_id=TENANT_A, client_id=CLIENT_A, now=now)
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT status FROM meta_revenue_attribution WHERE tenant_id = %s::uuid AND lead_id = 47011",
                (TENANT_A,),
            )
            self.assertEqual(cur.fetchone()[0], "frozen")
            cur.execute(
                """
                SELECT conversion_value FROM daily_performance
                 WHERE client_id = %s::uuid AND external_campaign_id = 'camp-edge-before'
                """,
                (CLIENT_A,),
            )
            self.assertEqual(float(cur.fetchone()[0]), 111)
            cur.execute(
                """
                SELECT conversion_value FROM daily_performance
                 WHERE client_id = %s::uuid AND external_campaign_id = 'camp-edge-after'
                """,
                (CLIENT_A,),
            )
            self.assertEqual(float(cur.fetchone()[0]), 222)

    def test_zzza_two_account_freeze_uses_row_timezone(self) -> None:
        self._enable_jobs()
        os.environ["PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED"] = "1"
        lead_at = datetime(2026, 9, 30, 16, 0, tzinfo=timezone.utc)
        self._insert_lead(48001, CLIENT_A, lead_at, "90", status="chot")
        self._attr(TENANT_A, CLIENT_A, 48001, lead_at, campaign="camp-hcm")
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO client_channel_accounts (
                    client_id, channel, external_account_id, status, timezone_name, tenant_id, updated_at
                ) VALUES
                  (%s::uuid, 'meta', 'act_111', 'active', 'Asia/Ho_Chi_Minh', %s::uuid, '2026-01-01T00:00:00Z'),
                  (%s::uuid, 'meta', 'act_222', 'active', 'America/Los_Angeles', %s::uuid, '2026-12-01T00:00:00Z')
                ON CONFLICT (client_id, channel, external_account_id) DO UPDATE
                  SET timezone_name = EXCLUDED.timezone_name, updated_at = EXCLUDED.updated_at
                """,
                (CLIENT_A, TENANT_A, CLIENT_A, TENANT_A),
            )
            cur.execute(
                """
                INSERT INTO hub_campaign_map (
                    client_id, hub_campaign_id, channel, external_campaign_id, external_account_id, active
                ) VALUES
                  (%s::uuid, 111, 'meta', 'camp-hcm', 'act_111', TRUE),
                  (%s::uuid, 222, 'meta', 'camp-la', 'act_222', TRUE)
                ON CONFLICT (client_id, channel, external_campaign_id) DO UPDATE
                  SET external_account_id = EXCLUDED.external_account_id, active = TRUE
                """,
                (CLIENT_A, CLIENT_A),
            )
            cur.execute("INSERT INTO crm_customers (name) VALUES ('freeze-tz') RETURNING id")
            customer_id = cur.fetchone()[0]
            cur.execute(
                """
                INSERT INTO crm_contracts (customer_id, lead_id, status, amount_vnd, agency_client_id)
                VALUES (%s, 48001, 'active', 7770000, %s)
                """,
                (customer_id, CLIENT_A),
            )
            cur.execute(
                """
                INSERT INTO daily_performance (
                    client_id, tenant_id, channel, external_account_id, external_campaign_id,
                    performance_date, spend, conversion_value, insight_level, currency
                ) VALUES
                  (%s::uuid, %s::uuid, 'meta', 'act_111', 'camp-hcm', '2026-09-30', 10, 7770000, 'campaign', 'VND'),
                  (%s::uuid, %s::uuid, 'meta', 'act_222', 'camp-la', '2026-09-30', 10, 0, 'campaign', 'VND')
                """,
                (CLIENT_A, TENANT_A, CLIENT_A, TENANT_A),
            )
            cur.execute(
                "UPDATE crm_leads SET is_duplicate = TRUE WHERE agency_client_id = %s::uuid AND sqlite_lead_id <> 48001",
                (CLIENT_A,),
            )
            cur.execute(
                "DELETE FROM meta_revenue_attribution WHERE tenant_id = %s::uuid AND lead_id <> 48001",
                (TENANT_A,),
            )
            cur.execute(
                "SELECT ptt_meta_lead_timezone(%s::uuid, %s::uuid, 'camp-hcm', 'act_111')",
                (TENANT_A, CLIENT_A),
            )
            self.assertEqual(cur.fetchone()[0], "Asia/Ho_Chi_Minh")
            cur.execute(
                "SELECT ptt_meta_lead_timezone(%s::uuid, %s::uuid, 'camp-la', 'act_222')",
                (TENANT_A, CLIENT_A),
            )
            self.assertEqual(cur.fetchone()[0], "America/Los_Angeles")
        from ptt_meta.revenue_attribution import run_revenue_sync

        run_revenue_sync(
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            now=datetime(2026, 12, 30, 2, 0, tzinfo=timezone.utc),
        )
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT conversion_value FROM daily_performance
                 WHERE client_id = %s::uuid AND external_campaign_id = 'camp-hcm'
                   AND performance_date = '2026-09-30' AND insight_level = 'campaign'
                """,
                (CLIENT_A,),
            )
            self.assertEqual(float(cur.fetchone()[0]), 7770000)
            cur.execute(
                "SELECT status FROM meta_revenue_attribution WHERE tenant_id = %s::uuid AND lead_id = 48001",
                (TENANT_A,),
            )
            self.assertEqual(cur.fetchone()[0], "frozen")

    def test_zzzb_lead_date_explain_200x50(self) -> None:
        self._enable_jobs()
        os.environ["PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED"] = "1"
        stamp = datetime(2026, 12, 10, 19, 0, tzinfo=timezone.utc)
        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO client_channel_accounts (
                    client_id, channel, external_account_id, status, timezone_name, tenant_id
                ) VALUES (%s::uuid, 'meta', 'act_perf', 'active', 'Asia/Ho_Chi_Minh', %s::uuid)
                ON CONFLICT (client_id, channel, external_account_id) DO UPDATE
                  SET timezone_name = EXCLUDED.timezone_name
                """,
                (CLIENT_A, TENANT_A),
            )
            cur.execute(
                """
                INSERT INTO hub_campaign_map (
                    client_id, hub_campaign_id, channel, external_campaign_id, external_account_id, active
                )
                SELECT %s::uuid, 1000 + g, 'meta', 'camp-perf-' || g, 'act_perf', TRUE
                  FROM generate_series(1, 200) AS g
                ON CONFLICT (client_id, channel, external_campaign_id) DO UPDATE
                  SET external_account_id = EXCLUDED.external_account_id
                """,
                (CLIENT_A,),
            )
            cur.execute(
                """
                INSERT INTO crm_leads (
                    sqlite_lead_id, full_name, phone, email, status, source, agency_client_id,
                    channel, meta_json, received_at, created_at, campaign_id
                )
                SELECT 800000 + (c.g - 1) * 50 + l.n,
                       'P', '', '', 'new', 'facebook', %s::uuid, 'meta', '{"lead_score":"90"}'::jsonb,
                       %s, %s, 'camp-perf-' || c.g
                  FROM generate_series(1, 200) AS c(g)
                  CROSS JOIN generate_series(1, 50) AS l(n)
                ON CONFLICT (sqlite_lead_id) DO NOTHING
                """,
                (CLIENT_A, stamp, stamp),
            )
            cur.execute(
                """
                INSERT INTO meta_lead_attribution (
                    tenant_id, client_id, lead_id, lead_created_at, campaign_id, adset_id, ad_id,
                    match_method, match_level
                )
                SELECT %s::uuid, %s::uuid, 800000 + (c.g - 1) * 50 + l.n, %s,
                       'camp-perf-' || c.g, 'adset-1', 'ad-1', 'utm_id', 'ad'
                  FROM generate_series(1, 200) AS c(g)
                  CROSS JOIN generate_series(1, 50) AS l(n)
                ON CONFLICT (tenant_id, lead_id) DO NOTHING
                """,
                (TENANT_A, CLIENT_A, stamp),
            )
            cur.execute("ANALYZE crm_leads")
            cur.execute("ANALYZE meta_lead_attribution")
            cur.execute("ANALYZE hub_campaign_map")
            cur.execute("ANALYZE client_channel_accounts")
            cur.execute(
                """
                EXPLAIN (ANALYZE, FORMAT TEXT)
                WITH lead_campaigns AS (
                  SELECT DISTINCT c.tenant_id,
                         l.agency_client_id AS client_id,
                         a.campaign_id
                    FROM crm_leads l
                    JOIN clients c ON c.id = l.agency_client_id
                    LEFT JOIN meta_lead_attribution a
                      ON a.lead_id = l.sqlite_lead_id AND a.tenant_id = c.tenant_id
                   WHERE c.tenant_id = %s::uuid
                ),
                lead_tz AS (
                  SELECT client_id, campaign_id,
                         ptt_meta_lead_timezone(tenant_id, client_id, campaign_id) AS tz
                    FROM lead_campaigns
                )
                SELECT COUNT(*)
                  FROM crm_leads l
                  JOIN clients c ON c.id = l.agency_client_id
                  LEFT JOIN meta_lead_attribution a
                    ON a.lead_id = l.sqlite_lead_id AND a.tenant_id = c.tenant_id
                  LEFT JOIN lead_tz
                    ON lead_tz.client_id = l.agency_client_id
                   AND lead_tz.campaign_id IS NOT DISTINCT FROM a.campaign_id
                 WHERE c.tenant_id = %s::uuid
                   AND COALESCE(l.is_duplicate, FALSE) = FALSE
                   AND l.agency_client_id = %s::uuid
                   AND (COALESCE(l.received_at, l.created_at)
                        AT TIME ZONE COALESCE(lead_tz.tz, 'Asia/Ho_Chi_Minh'))::date >= '2026-12-11'::date
                   AND (COALESCE(l.received_at, l.created_at)
                        AT TIME ZONE COALESCE(lead_tz.tz, 'Asia/Ho_Chi_Minh'))::date <= '2026-12-11'::date
                """,
                (TENANT_A, TENANT_A, CLIENT_A),
            )
            plan = "\n".join(row[0] for row in cur.fetchall())
        elapsed_ms = None
        for line in plan.splitlines():
            if "Execution Time:" in line:
                elapsed_ms = float(line.split(":")[1].strip().split()[0])
        self.assertIsNotNone(elapsed_ms, plan)
        print(f"EXPLAIN_ANALYZE_MS={elapsed_ms}")
        self.assertLess(elapsed_ms, 500.0, plan)
        self.assertNotIn("information_schema", plan.lower())
        self.assertNotIn("pg_timezone_names", plan.lower())
