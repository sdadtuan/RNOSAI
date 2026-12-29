"""GĐ4 4A on Postgres. Throwaway DB only: name contains test, port is not 5432/5433."""
from __future__ import annotations

import json
import os
import unittest
import uuid
from pathlib import Path
from urllib.parse import urlparse

from tests.meta_agent_net_guard import block_outbound_network

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2027-01-02-meta-agent-gd4-4a-crm-attribution.sql"
DOWN = ROOT / "docs" / "specs" / "2027-01-02-meta-agent-gd4-4a-crm-attribution.down.sql"
C18 = ROOT / "docs" / "specs" / "2026-12-15-meta-agent-gd2-utm.sql"
URL_ENV = "PTT_META_GD4_4A_TEST_DATABASE_URL"
APP = "gd4_4a_rls_app"
TENANT_A = "a4000000-0000-4000-8000-00000000000a"
TENANT_B = "a4000000-0000-4000-8000-00000000000b"
CLIENT_A = "a4000000-0000-4000-8000-0000000000ca"
CLIENT_B = "a4000000-0000-4000-8000-0000000000cb"
PSQL = os.environ.get("PSQL", "/opt/homebrew/opt/postgresql@17/bin/psql")


def _require_safe_url() -> str:
    url = os.environ.get(URL_ENV, "").strip()
    if not url:
        raise unittest.SkipTest("no gd4 4a test database")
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


class TestGd4MigrationAndFlows(unittest.TestCase):
    def setUp(self) -> None:
        self._net = block_outbound_network()
        self._net.__enter__()

    def tearDown(self) -> None:
        self._net.__exit__(None, None, None)

    @classmethod
    def setUpClass(cls) -> None:
        cls.url = _require_safe_url()
        cls.admin = _connect(cls.url)
        cls.admin.autocommit = True
        with cls.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM schema_migrations WHERE version = 'c18-utm'")
            if cur.fetchone() is None:
                cls.admin.autocommit = False
                _apply_sql(cls.admin, C18)
                cls.admin.autocommit = True
            cls.admin.autocommit = False
            _apply_sql(cls.admin, UP)
            _apply_sql(cls.admin, UP)
            cls.admin.autocommit = True
            cur.execute("SELECT 1")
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
                """
                INSERT INTO tenants (id, name)
                VALUES (%s::uuid, 'GD4 A'), (%s::uuid, 'GD4 B')
                ON CONFLICT (id) DO NOTHING
                """,
                (TENANT_A, TENANT_B),
            )
            cur.execute(
                """
                INSERT INTO clients (id, tenant_id, code, name)
                VALUES (%s::uuid, %s::uuid, 'GD4A', 'Client A'),
                       (%s::uuid, %s::uuid, 'GD4B', 'Client B')
                ON CONFLICT (id) DO NOTHING
                """,
                (CLIENT_A, TENANT_A, CLIENT_B, TENANT_B),
            )
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS crm_re_projects (
                    id BIGSERIAL PRIMARY KEY,
                    code TEXT
                );
                CREATE TABLE IF NOT EXISTS crm_re_project_lead_config (
                    project_id BIGINT PRIMARY KEY,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    webhook_enabled INTEGER NOT NULL DEFAULT 1
                );
                CREATE TABLE IF NOT EXISTS crm_re_project_website_routes (
                    id BIGSERIAL PRIMARY KEY,
                    project_id BIGINT NOT NULL,
                    route_key TEXT NOT NULL UNIQUE,
                    active INTEGER NOT NULL DEFAULT 1
                );
                """
            )

    @classmethod
    def tearDownClass(cls) -> None:
        cls.admin.close()

    def test_up_down_up_and_backfill_only_meta(self) -> None:
        conn = self.admin
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO tenants (id, name)
                VALUES (%s::uuid, 'GD4 A'), (%s::uuid, 'GD4 B')
                ON CONFLICT (id) DO NOTHING
                """,
                (TENANT_A, TENANT_B),
            )
            cur.execute(
                """
                INSERT INTO clients (id, tenant_id, code, name)
                VALUES (%s::uuid, %s::uuid, 'GD4A', 'Client A'),
                       (%s::uuid, %s::uuid, 'GD4B', 'Client B')
                ON CONFLICT (id) DO NOTHING
                """,
                (CLIENT_A, TENANT_A, CLIENT_B, TENANT_B),
            )
            cur.execute(
                """
                INSERT INTO daily_performance (
                    client_id, tenant_id, channel, external_campaign_id, external_campaign_name,
                    performance_date, spend, conversions, conversion_value
                ) VALUES
                    (%s::uuid, %s::uuid, 'meta', 'camp-backfill', 'Spring', '2026-12-01', 100, 2, 50),
                    (%s::uuid, %s::uuid, 'zalo', 'camp-zalo', 'Zalo', '2026-12-01', 80, 1, 40)
                ON CONFLICT DO NOTHING
                """,
                (CLIENT_A, TENANT_A, CLIENT_A, TENANT_A),
            )
        _apply_sql(conn, DOWN)
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'daily_performance' AND column_name = 'conversion_value_platform'
                """
            )
            self.assertIsNone(cur.fetchone())
            cur.execute(
                """
                SELECT 1 FROM information_schema.columns
                 WHERE table_name = 'crm_leads' AND column_name = 'utm_source'
                """
            )
            self.assertIsNotNone(cur.fetchone())
        _apply_sql(conn, UP)
        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT conversion_value, conversion_value_platform, conversions, conversions_platform
                  FROM daily_performance
                 WHERE client_id = %s::uuid AND channel = 'meta' AND external_campaign_id = 'camp-backfill'
                """,
                (CLIENT_A,),
            )
            meta = cur.fetchone()
            self.assertEqual(float(meta[0]), 50)
            self.assertEqual(float(meta[1]), 50)
            cur.execute(
                """
                SELECT conversion_value, conversion_value_platform
                  FROM daily_performance
                 WHERE client_id = %s::uuid AND channel = 'zalo' AND external_campaign_id = 'camp-zalo'
                """,
                (CLIENT_A,),
            )
            zalo = cur.fetchone()
            self.assertEqual(float(zalo[0]), 40)
            self.assertIsNone(zalo[1])
            cur.execute(
                """
                SELECT relrowsecurity, relforcerowsecurity
                  FROM pg_class WHERE relname = 'meta_lead_attribution'
                """
            )
            rls = cur.fetchone()
            self.assertTrue(rls[0] and rls[1])

    def test_python_sync_split_does_not_overwrite_crm_value(self) -> None:
        os.environ["PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_AD_LEVEL_INSIGHTS_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_TENANT_RLS_ENABLED"] = "1"
        os.environ["DATABASE_URL"] = self.url
        from ptt_meta.insights_sync import upsert_daily_performance
        from ptt_meta.tenant_scope import tenant_context

        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO daily_performance (
                    client_id, tenant_id, channel, external_campaign_id, external_campaign_name,
                    performance_date, spend, conversions, conversion_value
                ) VALUES (%s::uuid, %s::uuid, 'meta', 'camp-meta', 'Spring', '2026-12-01', 100, 3, 77)
                ON CONFLICT DO NOTHING
                """,
                (CLIENT_A, TENANT_A),
            )
            cur.execute(
                """
                UPDATE daily_performance
                   SET conversion_value = 77, conversions = 3
                 WHERE client_id = %s::uuid AND channel = 'meta' AND external_campaign_id = 'camp-meta'
                """,
                (CLIENT_A,),
            )
        with tenant_context(TENANT_A):
            upsert_daily_performance(
            {
                "client_id": CLIENT_A,
                "channel": "meta",
                "external_account_id": "act_1",
                "external_campaign_id": "camp-meta",
                "external_campaign_name": "Spring",
                "hub_campaign_map_id": None,
                "performance_date": "2026-12-01",
                "currency": "VND",
                "spend": 100,
                "impressions": 10,
                "clicks": 2,
                "reach": None,
                "frequency": None,
                "cpc": None,
                "cpm": None,
                "ctr": None,
                "leads_platform": 1,
                "leads_crm": 0,
                "conversions": 0,
                "conversion_value": 0,
                "conversions_platform": 4,
                "conversion_value_platform": 88,
                "raw_insights": "{}",
                "insight_level": "campaign",
                "external_adset_id": "",
                "external_ad_id": "",
                "tenant_id": TENANT_A,
            }
            )
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT conversion_value, conversion_value_platform
                  FROM daily_performance
                 WHERE client_id = %s::uuid AND channel = 'meta' AND external_campaign_id = 'camp-meta'
                """,
                (CLIENT_A,),
            )
            row = cur.fetchone()
        self.assertEqual(float(row[0]), 77)
        self.assertEqual(float(row[1]), 88)
        with tenant_context(TENANT_A):
            upsert_daily_performance(
                {
                    "client_id": CLIENT_A,
                    "channel": "meta",
                    "external_account_id": "act_1",
                    "external_campaign_id": "camp-meta",
                    "external_campaign_name": "Spring",
                    "hub_campaign_map_id": None,
                    "performance_date": "2026-12-01",
                    "currency": "VND",
                    "spend": 110,
                    "impressions": 11,
                    "clicks": 3,
                    "reach": None,
                    "frequency": None,
                    "cpc": None,
                    "cpm": None,
                    "ctr": None,
                    "leads_platform": 1,
                    "leads_crm": 0,
                    "conversions": 0,
                    "conversion_value": 0,
                    "raw_insights": "{}",
                    "insight_level": "campaign",
                    "external_adset_id": "",
                    "external_ad_id": "",
                    "tenant_id": TENANT_A,
                }
            )
        with self.admin.cursor() as cur:
            cur.execute(
                """
                SELECT conversion_value, conversion_value_platform
                  FROM daily_performance
                 WHERE client_id = %s::uuid AND channel = 'meta' AND external_campaign_id = 'camp-meta'
                """,
                (CLIENT_A,),
            )
            kept = cur.fetchone()
        self.assertEqual(float(kept[0]), 77)
        self.assertEqual(float(kept[1]), 88)
        from ptt_meta.roas import apply_crm_value_split_display

        display = apply_crm_value_split_display(
            {"summary": {"total_spend": 110, "total_conversion_value": 77, "avg_roas": 0.7, "roas_stub": False}},
            platform_conversion_value=88,
        )
        self.assertTrue(display["summary"]["crm_revenue_available"])
        os.environ["PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED"] = "0"
        os.environ["PTT_META_AGENT_AD_LEVEL_INSIGHTS_ENABLED"] = "0"
        os.environ["PTT_META_AGENT_TENANT_RLS_ENABLED"] = "0"

    def test_utm_write_and_flag_off_leaves_null(self) -> None:
        os.environ["DATABASE_URL"] = self.url
        from ptt_crm.lead_utm_write import write_lead_utm_columns

        lead_on = 940000001
        lead_off = 940000002
        with self.admin.cursor() as cur:
            for lead_id in (lead_on, lead_off):
                cur.execute(
                    """
                    INSERT INTO crm_leads (sqlite_lead_id, full_name, phone, email, status, source, agency_client_id, channel, meta_json)
                    VALUES (%s, 'Lead', '0900000001', 'a@example.com', 'new', 'website', %s::uuid, 'website', '{}'::jsonb)
                    ON CONFLICT (sqlite_lead_id) DO NOTHING
                    """,
                    (lead_id, CLIENT_A),
                )
        os.environ["PTT_META_AGENT_UTM_CAPTURE_ENABLED"] = "0"
        write_lead_utm_columns(lead_off, {"utm_source": "meta", "utm_campaign": "Spring"})
        os.environ["PTT_META_AGENT_UTM_CAPTURE_ENABLED"] = "1"
        write_lead_utm_columns(
            lead_on,
            {
                "utm_source": "META",
                "utm_medium": "CPC",
                "utm_campaign": "Spring",
                "utm_content": "11",
                "utm_term": "22",
                "fbclid": "abc",
                "ad_id": "11",
            },
        )
        with self.admin.cursor() as cur:
            cur.execute("SELECT utm_source, utm_campaign, meta_ad_id, fbclid FROM crm_leads WHERE sqlite_lead_id = %s", (lead_on,))
            on = cur.fetchone()
            cur.execute("SELECT utm_source, utm_campaign FROM crm_leads WHERE sqlite_lead_id = %s", (lead_off,))
            off = cur.fetchone()
        self.assertEqual(on[0], "meta")
        self.assertEqual(on[1], "Spring")
        self.assertEqual(on[2], "11")
        self.assertEqual(on[3], "abc")
        self.assertIsNone(off[0])
        self.assertIsNone(off[1])
        os.environ["PTT_META_AGENT_UTM_CAPTURE_ENABLED"] = "0"

    def test_python_queue_and_form_ingest_write_utm_when_flag_on(self) -> None:
        os.environ["DATABASE_URL"] = self.url
        from ptt_crm.lead_ingest_pg import ingest_legacy_item_pg
        from ptt_jobs.handlers.form_ingest import process_form_ingest_payload

        os.environ["PTT_META_AGENT_UTM_CAPTURE_ENABLED"] = "1"
        created = ingest_legacy_item_pg(
            {
                "full_name": "Queue Lead",
                "phone": "0901111222",
                "email": "queue@example.com",
                "utm_source": "META",
                "utm_medium": "CPC",
                "utm_campaign": "Spring",
                "utm_content": "11",
                "utm_term": "22",
                "fbclid": "queue-click",
                "meta": {"facebook_leadgen_id": "8001", "ad_id": "11", "adset_id": "22", "campaign_id": "33"},
            },
            channel="website",
            client_id=CLIENT_A,
            default_source="website",
            ts="2026-12-02T00:00:00Z",
        )
        self.assertIn(created["status"], {"created_assigned", "created_unassigned"})
        form = process_form_ingest_payload(
            {
                "full_name": "Form Lead",
                "phone": "0901111333",
                "email": "form@example.com",
                "utm_source": "facebook",
                "utm_medium": "paid",
                "utm_campaign": "Spring",
                "utm_content": "11",
                "utm_term": "22",
                "fbclid": "form-click",
                "client_id": CLIENT_A,
            }
        )
        self.assertTrue(form.get("ok"), form)
        dup = ingest_legacy_item_pg(
            {
                "full_name": "Queue Lead",
                "phone": "0901111222",
                "email": "queue@example.com",
                "utm_campaign": "Other",
                "meta": {"facebook_leadgen_id": "8001"},
            },
            channel="website",
            client_id=CLIENT_A,
            default_source="website",
            ts="2026-12-02T00:00:00Z",
        )
        self.assertEqual(dup["status"], "duplicate_seen")
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT utm_source, utm_campaign, meta_ad_id, fbclid FROM crm_leads WHERE sqlite_lead_id = %s",
                (created["lead_id"],),
            )
            row = cur.fetchone()
            cur.execute(
                "SELECT utm_source, utm_campaign, meta_ad_id, fbclid FROM crm_leads WHERE sqlite_lead_id = %s",
                (form["lead_id"],),
            )
            form_row = cur.fetchone()
            cur.execute("SELECT utm_campaign FROM crm_leads WHERE sqlite_lead_id = %s", (created["lead_id"],))
            self.assertEqual(cur.fetchone()[0], "Spring")
        self.assertEqual(row[0], "meta")
        self.assertEqual(row[1], "Spring")
        self.assertEqual(row[2], "11")
        self.assertEqual(row[3], "queue-click")
        self.assertEqual(form_row[0], "facebook")
        self.assertEqual(form_row[3], "form-click")

        os.environ["PTT_META_AGENT_UTM_CAPTURE_ENABLED"] = "0"
        off = ingest_legacy_item_pg(
            {
                "full_name": "Off Lead",
                "phone": "0901111444",
                "email": "off@example.com",
                "utm_source": "meta",
                "utm_campaign": "Spring",
            },
            channel="website",
            client_id=CLIENT_A,
            default_source="website",
            ts="2026-12-02T00:00:00Z",
        )
        with self.admin.cursor() as cur:
            cur.execute("SELECT utm_source, utm_campaign FROM crm_leads WHERE sqlite_lead_id = %s", (off["lead_id"],))
            off_row = cur.fetchone()
        self.assertIsNone(off_row[0])
        self.assertIsNone(off_row[1])

    def test_attribution_match_isolation_idempotent_and_kpi(self) -> None:
        os.environ["DATABASE_URL"] = self.url
        os.environ["PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED"] = "1"
        from ptt_meta.lead_attribution import coverage_report, run_lead_attribution

        with self.admin.cursor() as cur:
            cur.execute(
                """
                INSERT INTO daily_performance (
                    client_id, tenant_id, channel, external_campaign_id, external_campaign_name,
                    external_adset_id, external_ad_id, insight_level, performance_date, spend
                ) VALUES
                    (%s::uuid, %s::uuid, 'meta', '33', 'Spring', '22', '11', 'ad', '2026-12-02', 10),
                    (%s::uuid, %s::uuid, 'meta', '33', 'DupName', '', NULL, 'campaign', '2026-12-02', 10),
                    (%s::uuid, %s::uuid, 'meta', '44', 'DupName', '', NULL, 'campaign', '2026-12-02', 10),
                    (%s::uuid, %s::uuid, 'meta', '33', 'Spring', '22', '11', 'ad', '2026-12-02', 10)
                ON CONFLICT DO NOTHING
                """,
                (CLIENT_A, TENANT_A, CLIENT_A, TENANT_A, CLIENT_A, TENANT_A, CLIENT_B, TENANT_B),
            )
            leads = [
                (940000101, CLIENT_A, "facebook", "facebook", False, {"facebook_leadgen_id": "9001", "ad_id": "11"}),
                (940000102, CLIENT_A, "facebook", "facebook", False, {"facebook_leadgen_id": "9002"}),
                (940000103, CLIENT_A, "website", "website", False, {"utm_content": "11"}),
                (940000104, CLIENT_A, "website", "website", False, {"utm_campaign": "Spring"}),
                (940000105, CLIENT_A, "website", "website", False, {"utm_campaign": "DupName"}),
                (940000106, CLIENT_A, "website", "website", True, {"utm_content": "11"}),
                (940000107, CLIENT_B, "facebook", "facebook", False, {"facebook_leadgen_id": "9007", "ad_id": "11"}),
                (940000108, None, "website", "website", False, {"utm_campaign": "Spring"}),
                (940000109, CLIENT_A, "facebook", "facebook", False, {"facebook_leadgen_id": "9009", "ad_id": "999"}),
                (
                    940000110,
                    CLIENT_A,
                    "website",
                    "website",
                    False,
                    {"utm": {"source": "fb", "medium": "cpc", "campaign": "Spring", "content": "11", "term": "22"}},
                ),
            ]
            for lead_id, client, channel, source, dup, meta in leads:
                cur.execute(
                    """
                    INSERT INTO crm_leads (
                        sqlite_lead_id, full_name, status, source, is_duplicate,
                        agency_client_id, channel, meta_json, created_at, received_at
                    ) VALUES (
                        %s, 'L', 'new', %s, %s, %s::uuid, %s, %s::jsonb, NOW(), NOW()
                    )
                    ON CONFLICT (sqlite_lead_id) DO UPDATE SET meta_json = EXCLUDED.meta_json
                    """,
                    (lead_id, source, dup, client, channel, json.dumps(meta)),
                )
        first = run_lead_attribution(tenant_id=TENANT_A)
        second = run_lead_attribution(tenant_id=TENANT_A)
        self.assertTrue(first["ok"])
        run_lead_attribution(tenant_id=TENANT_B)

        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT match_method, match_level, unmatched_reason FROM meta_lead_attribution WHERE tenant_id = %s::uuid AND lead_id = %s",
                (TENANT_A, 940000101),
            )
            self.assertEqual(cur.fetchone(), ("lead_ads_id", "ad", None))
            cur.execute(
                "SELECT unmatched_reason FROM meta_lead_attribution WHERE tenant_id = %s::uuid AND lead_id = %s",
                (TENANT_A, 940000102),
            )
            self.assertEqual(cur.fetchone()[0], "lead_ads_missing_ad_id")
            cur.execute(
                "SELECT match_method, match_level FROM meta_lead_attribution WHERE tenant_id = %s::uuid AND lead_id = %s",
                (TENANT_A, 940000103),
            )
            self.assertEqual(cur.fetchone(), ("utm_id", "ad"))
            cur.execute(
                "SELECT match_method FROM meta_lead_attribution WHERE tenant_id = %s::uuid AND lead_id = %s",
                (TENANT_A, 940000104),
            )
            self.assertEqual(cur.fetchone()[0], "utm_name")
            cur.execute(
                "SELECT unmatched_reason FROM meta_lead_attribution WHERE tenant_id = %s::uuid AND lead_id = %s",
                (TENANT_A, 940000105),
            )
            self.assertEqual(cur.fetchone()[0], "ambiguous_name")
            cur.execute(
                "SELECT match_method, unmatched_reason FROM meta_lead_attribution WHERE tenant_id = %s::uuid AND lead_id = %s",
                (TENANT_A, 940000109),
            )
            self.assertEqual(cur.fetchone(), ("unmatched", "ad_not_in_client"))
            cur.execute(
                "SELECT utm_source, utm_campaign, utm_content FROM crm_leads WHERE sqlite_lead_id = %s",
                (940000110,),
            )
            self.assertEqual(cur.fetchone(), ("fb", "Spring", "11"))
            cur.execute(
                "SELECT 1 FROM meta_lead_attribution WHERE lead_id = %s",
                (940000106,),
            )
            self.assertIsNone(cur.fetchone())
            cur.execute(
                "SELECT tenant_id::text, match_method FROM meta_lead_attribution WHERE lead_id = %s",
                (940000107,),
            )
            other = cur.fetchone()
            self.assertEqual(other[0], TENANT_B)
            self.assertEqual(other[1], "lead_ads_id")
            cur.execute(
                "SELECT COUNT(*) FROM meta_lead_attribution WHERE tenant_id = %s::uuid",
                (TENANT_A,),
            )
            count_a = cur.fetchone()[0]
        third = run_lead_attribution(tenant_id=TENANT_A)
        with self.admin.cursor() as cur:
            cur.execute(
                "SELECT COUNT(*) FROM meta_lead_attribution WHERE tenant_id = %s::uuid",
                (TENANT_A,),
            )
            self.assertEqual(cur.fetchone()[0], count_a)
        self.assertGreaterEqual(second["unchanged"] + third["unchanged"], 1)

        kpi = coverage_report(tenant_id=TENANT_A, client_id=CLIENT_A)
        self.assertGreaterEqual(kpi["lead_ads_total"], 3)
        self.assertLess(kpi["coverage_pct"], 100)
        self.assertIsNotNone(kpi["coverage_pct"])
        empty = coverage_report(tenant_id=TENANT_A, client_id=CLIENT_A, date_from="2099-01-01", date_to="2099-01-02")
        self.assertFalse(empty.get("ok", True))
        self.assertIn("ptt_meta_lead_timezone missing", str(empty.get("error") or ""))

        app = _connect(self.url, user=APP, password="gd4-test")
        app.autocommit = False
        with app.cursor() as cur:
            cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
            cur.execute("SELECT COUNT(*) FROM meta_lead_attribution WHERE tenant_id = %s::uuid", (TENANT_B,))
            self.assertEqual(cur.fetchone()[0], 0)
        app.rollback()
        app.close()
        os.environ["PTT_META_AGENT_CRM_ATTRIBUTION_ENABLED"] = "0"
        skipped = run_lead_attribution(tenant_id=TENANT_A)
        self.assertTrue(skipped.get("skipped"))


if __name__ == "__main__":
    unittest.main()
