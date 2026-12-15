"""B6: ad-level insights stay behind the flag and do not duplicate rows."""
from __future__ import annotations

import os
import unittest
import uuid
from datetime import date
from pathlib import Path

from ptt_meta.insights_sync import (
    AD_LEVEL_FLAG,
    format_duplicate_group_count,
    upsert_daily_performance,
)

ROOT = Path(__file__).resolve().parents[1]
COLUMNS = ROOT / "docs/specs/2026-12-15-meta-agent-ad-insights.sql"
INDEX = ROOT / "docs/specs/2026-12-15-meta-agent-ad-insights-index.sql"
INDEX_DOWN = ROOT / "docs/specs/2026-12-15-meta-agent-ad-insights-index.down.sql"
COLUMNS_DOWN = ROOT / "docs/specs/2026-12-15-meta-agent-ad-insights.down.sql"
DUPES = ROOT / "docs/specs/2026-12-15-meta-agent-ad-insights-duplicates.sql"
TENANT = "00000000-0000-4000-8000-000000000001"
CLIENT = "00000000-0000-4000-8000-0000000000c1"


def _split_sql(sql: str) -> list[str]:
    parts: list[str] = []
    buf: list[str] = []
    i = 0
    marker: str | None = None
    while i < len(sql):
        if marker is not None:
            if sql.startswith(marker, i):
                buf.append(marker)
                i += len(marker)
                marker = None
                continue
            buf.append(sql[i])
            i += 1
            continue
        if sql.startswith("$$", i):
            marker = "$$"
            buf.append("$$")
            i += 2
            continue
        if sql[i] == ";" and marker is None:
            text = "".join(buf).strip()
            if text:
                parts.append(text)
            buf = []
            i += 1
            continue
        buf.append(sql[i])
        i += 1
    tail = "".join(buf).strip()
    if tail:
        parts.append(tail)
    return parts


class TestDuplicateCountText(unittest.TestCase):
    def test_count_formatter_has_no_identifiers(self) -> None:
        text = format_duplicate_group_count(2)
        self.assertEqual(text, "potential_duplicate_groups=2")
        self.assertNotIn(CLIENT, text)
        sql = DUPES.read_text(encoding="utf-8")
        self.assertIn("COUNT(*)", sql)
        self.assertNotIn("client_id::", sql)


class TestAdInsightUpsert(unittest.TestCase):
    def test_flag_off_keeps_one_campaign_row_and_flag_on_dedupes_ads(self) -> None:
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL", "").strip()
        if not url:
            self.skipTest("PTT_META_TENANT_TEST_DATABASE_URL is not set")
        import psycopg2

        from tests.meta_agent_env import restored_env

        conn = psycopg2.connect(url, connect_timeout=3)
        with restored_env(DATABASE_URL=url, **{AD_LEVEL_FLAG: "0"}):
            self._run_upsert(conn)

    def _run_upsert(self, conn: object) -> None:
        conn.autocommit = True
        try:
            with conn.cursor() as cur:
                _reset(cur)
                _bootstrap(cur)
                for statement in _split_sql(COLUMNS.read_text(encoding="utf-8")):
                    cur.execute(statement)
                cur.execute(
                    """
                    INSERT INTO daily_performance (
                        client_id, channel, external_campaign_id, external_adset_id,
                        insight_level, performance_date, tenant_id, external_ad_id, currency
                    ) VALUES
                    (%s::uuid, 'meta', 'camp', '', 'campaign', '2026-01-01', %s::uuid, '', 'VND'),
                    (%s::uuid, 'meta', 'camp', '', 'campaign', '2026-01-01', %s::uuid, '', 'VND')
                    """,
                    (CLIENT, TENANT, CLIENT, TENANT),
                )
                cur.execute(DUPES.read_text(encoding="utf-8"))
                self.assertEqual(cur.fetchone()[0], 1)
                cur.execute("DELETE FROM daily_performance")
                cur.execute(INDEX.read_text(encoding="utf-8"))
                cur.execute(
                    """
                    CREATE UNIQUE INDEX IF NOT EXISTS idx_daily_performance_grain_unique
                    ON daily_performance (
                        client_id, channel, external_campaign_id, external_adset_id,
                        insight_level, performance_date
                    )
                    """
                )

            record = _record(spend="10", level="campaign", ad_id="")
            upsert_daily_performance(record)
            record["spend"] = "11"
            upsert_daily_performance(record)
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT COUNT(*)::int, MAX(spend)::text, MAX(insight_level), COALESCE(MAX(external_ad_id), '')
                    FROM daily_performance
                    WHERE insight_level = 'campaign'
                    """
                )
                count, spend, level, ad_id = cur.fetchone()
            self.assertEqual((count, spend, level, ad_id), (1, "11", "campaign", ""))

            os.environ[AD_LEVEL_FLAG] = "1"
            first = _record(spend="4", level="ad", ad_id="ad-1")
            upsert_daily_performance(first)
            first["spend"] = "6"
            upsert_daily_performance(first)
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT external_ad_id, spend::text, sync_version, COUNT(*) OVER ()
                    FROM daily_performance
                    WHERE insight_level = 'ad'
                    """
                )
                ads = cur.fetchall()
                cur.execute(
                    "SELECT spend::text FROM daily_performance WHERE insight_level = 'campaign'"
                )
                campaign_spend = cur.fetchone()[0]
            self.assertEqual(ads, [("ad-1", "6", 2, 1)])
            self.assertEqual(campaign_spend, "11")

            os.environ[AD_LEVEL_FLAG] = "0"
            campaign = _record(spend="12", level="campaign", ad_id="")
            upsert_daily_performance(campaign)
            with conn.cursor() as cur:
                cur.execute("SELECT COUNT(*)::int FROM daily_performance WHERE insight_level = 'ad'")
                self.assertEqual(cur.fetchone()[0], 1)
                cur.execute("SELECT spend::text FROM daily_performance WHERE insight_level = 'campaign'")
                self.assertEqual(cur.fetchone()[0], "12")
                cur.execute(INDEX_DOWN.read_text(encoding="utf-8"))
                for statement in _split_sql(COLUMNS_DOWN.read_text(encoding="utf-8")):
                    cur.execute(statement)
                cur.execute(
                    "SELECT indexname FROM pg_indexes WHERE indexname = 'idx_daily_performance_grain_unique'"
                )
                self.assertEqual(cur.fetchone()[0], "idx_daily_performance_grain_unique")
                cur.execute("SELECT to_regclass('public.idx_daily_performance_grain_ad_unique')")
                self.assertIsNone(cur.fetchone()[0])
        finally:
            os.environ[AD_LEVEL_FLAG] = "0"
            try:
                with conn.cursor() as cur:
                    _reset(cur)
            finally:
                conn.close()


def _record(*, spend: str, level: str, ad_id: str) -> dict:
    return {
        "client_id": CLIENT,
        "tenant_id": TENANT,
        "channel": "meta",
        "external_account_id": "act_100",
        "external_campaign_id": "camp",
        "external_campaign_name": "Camp",
        "hub_campaign_map_id": None,
        "performance_date": date(2026, 1, 1),
        "currency": "VND",
        "spend": spend,
        "impressions": 1,
        "clicks": 1,
        "reach": None,
        "frequency": None,
        "cpc": None,
        "cpm": None,
        "ctr": None,
        "leads_platform": 0,
        "leads_crm": 0,
        "conversions": "0",
        "conversion_value": "0",
        "raw_insights": "{}",
        "insight_level": level,
        "external_adset_id": "adset" if level == "ad" else "",
        "external_adset_name": None,
        "external_ad_id": ad_id,
        "external_ad_name": None,
    }


def _bootstrap(cur: object) -> None:
    cur.execute(  # type: ignore[attr-defined]
        """
        CREATE TABLE daily_performance (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            client_id UUID NOT NULL,
            tenant_id UUID,
            channel TEXT NOT NULL,
            external_account_id TEXT,
            external_campaign_id TEXT NOT NULL,
            external_campaign_name TEXT,
            hub_campaign_map_id UUID,
            external_adset_id VARCHAR(128),
            external_adset_name VARCHAR(255),
            insight_level VARCHAR(16) NOT NULL DEFAULT 'campaign',
            performance_date DATE NOT NULL,
            currency VARCHAR(3) NOT NULL,
            spend NUMERIC,
            impressions INTEGER,
            clicks INTEGER,
            reach INTEGER,
            frequency NUMERIC,
            cpc NUMERIC,
            cpm NUMERIC,
            ctr NUMERIC,
            leads_platform INTEGER,
            leads_crm INTEGER,
            conversions NUMERIC,
            conversion_value NUMERIC,
            raw_insights JSONB,
            synced_at TIMESTAMPTZ,
            sync_version INTEGER NOT NULL DEFAULT 1
        )
        """
    )


def _reset(cur: object) -> None:
    for statement in (
        "DROP INDEX IF EXISTS idx_daily_performance_grain_ad_unique",
        "DROP INDEX IF EXISTS idx_daily_performance_grain_unique",
        "DROP TABLE IF EXISTS daily_performance CASCADE",
    ):
        cur.execute(statement)  # type: ignore[attr-defined]
