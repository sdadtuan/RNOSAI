"""B1: Graph version, account currency, and account-timezone insight dates."""
from __future__ import annotations

import os
import unittest
import urllib.error
from datetime import date, datetime, timezone
from pathlib import Path
from unittest.mock import MagicMock, patch

from ptt_meta.account_locale import (
    CURRENCY_FLAG,
    account_currency_code,
    insight_currency,
    insights_performance_date,
)
from ptt_meta.graph_version import GRAPH_VERSION_UNSET, crm_graph_api_version, graph_api_version
from tests.meta_agent_net_guard import block_outbound_network

ROOT = Path(__file__).resolve().parents[1]
BOUNDARY = datetime(2026, 1, 15, 20, 30, tzinfo=timezone.utc)
VND_ACCOUNT = {
    "id": "11111111-1111-1111-1111-111111111111",
    "client_id": "22222222-2222-2222-2222-222222222222",
    "external_account_id": "act_000001",
    "currency": "VND",
    "timezone_name": "Asia/Ho_Chi_Minh",
    "meta": {},
}
USD_ACCOUNT = {
    "id": "33333333-3333-3333-3333-333333333333",
    "client_id": "44444444-4444-4444-4444-444444444444",
    "external_account_id": "act_000002",
    "currency": "USD",
    "timezone_name": "America/Los_Angeles",
    "meta": {},
}


class TestGraphVersion(unittest.TestCase):
    def test_missing_or_invalid_does_not_pick_a_version(self) -> None:
        self.assertIsNone(graph_api_version({}))
        self.assertIsNone(graph_api_version({"PTT_META_GRAPH_VERSION": "latest"}))
        self.assertIsNone(graph_api_version({"CRM_FACEBOOK_GRAPH_VERSION": "v21.0"}))
        self.assertEqual(GRAPH_VERSION_UNSET, "graph_version_unset")

    def test_env_overrides(self) -> None:
        self.assertEqual(graph_api_version({"PTT_META_GRAPH_VERSION": "v22.0"}), "v22.0")
        self.assertEqual(graph_api_version({"PTT_META_GRAPH_VERSION": " v21.0 "}), "v21.0")
        self.assertIsNone(graph_api_version({"PTT_META_GRAPH_VERSION": ""}))

    def test_crm_fallback_uses_legacy_name_without_printing_it(self) -> None:
        self.assertEqual(crm_graph_api_version({"CRM_FACEBOOK_GRAPH_VERSION": "v21.0"}), "v21.0")
        self.assertIsNone(crm_graph_api_version({"PTT_META_GRAPH_VERSION": "", "CRM_FACEBOOK_GRAPH_VERSION": ""}))
        self.assertIsNone(crm_graph_api_version({}))
        with self.assertLogs("ptt_meta.graph_version", level="WARNING") as logs:
            self.assertIsNone(crm_graph_api_version({}))
        self.assertTrue(any("graph_version_unset" in line for line in logs.output))
        self.assertNotIn("v21.0", " ".join(logs.output))

    def test_graph_get_uses_configured_version_without_network(self) -> None:
        captured: list[str] = []

        def _open(url: object, timeout: int = 30) -> None:
            captured.append(str(getattr(url, "full_url", url)))
            raise urllib.error.URLError("blocked-in-test")

        with block_outbound_network():
            with patch.dict(os.environ, {"PTT_META_GRAPH_VERSION": "v22.0"}, clear=False):
                with patch("ptt_meta.graph_insights.urllib.request.urlopen", _open):
                    from ptt_meta.graph_insights import _graph_get

                    _graph_get("act_000001/insights", access_token="fixture-token", params={"fields": "spend"})
        self.assertEqual(len(captured), 1)
        self.assertTrue(captured[0].startswith("https://graph.facebook.com/v22.0/act_000001/insights?"))
        self.assertNotIn("EAA", captured[0])

    def test_unset_readers_do_not_call_meta(self) -> None:
        def _open(*_args: object, **_kwargs: object) -> None:
            raise AssertionError("urlopen")

        with patch.dict(os.environ, {}, clear=True):
            with patch("ptt_meta.graph_insights.urllib.request.urlopen", _open):
                from ptt_meta.graph_insights import _graph_get

                quiet = _graph_get("act_1/insights", access_token="fixture-token")
            with patch("ptt_meta.graph_capi.urllib.request.urlopen", _open):
                from ptt_meta.graph_capi import send_pixel_events

                capi = send_pixel_events(pixel_id="1", access_token="fixture-token", events=[{"event_name": "Lead"}])
            with patch("ptt_meta.graph_tokens.urllib.request.urlopen", _open):
                from ptt_meta.graph_tokens import exchange_long_lived_token

                token = exchange_long_lived_token("fixture-token")
            with patch("ptt_meta.campaign_write.urllib.request.urlopen", _open):
                from ptt_meta.campaign_write import apply_daily_budget

                write = apply_daily_budget(
                    account={"external_account_id": "act_1"},
                    external_campaign_id="camp",
                    daily_budget_vnd=1,
                )
        self.assertEqual(quiet.get("_graph_error"), "graph_version_unset")
        self.assertEqual(capi.get("_graph_error"), "graph_version_unset")
        self.assertEqual(token.get("_graph_error"), "graph_version_unset")
        self.assertEqual(write.get("error"), "pilot_mode_disabled")

    def test_campaign_write_unset_version_does_not_call_when_pilot_allows(self) -> None:
        def _open(*_args: object, **_kwargs: object) -> None:
            raise AssertionError("urlopen")

        env = {
            "PTT_META_CAMPAIGN_WRITE_STUB": "0",
            "PTT_META_CAMPAIGN_WRITE_PILOT": "1",
            "PTT_META_CAMPAIGN_WRITE_PILOT_CLIENTS": "c1",
            "PTT_META_CAMPAIGN_WRITE_PILOT_CAMPAIGNS": "camp",
        }
        with patch.dict(os.environ, env, clear=True):
            with patch("ptt_meta.campaign_write.resolve_meta_access_token", return_value="fixture-token"):
                with patch("ptt_meta.campaign_write.urllib.request.urlopen", _open):
                    from ptt_meta.campaign_write import apply_daily_budget

                    write = apply_daily_budget(
                        account={"external_account_id": "act_1", "client_id": "c1"},
                        external_campaign_id="camp",
                        daily_budget_vnd=1,
                        client_id="c1",
                    )
        self.assertEqual(write.get("error"), "graph_version_unset")

    def test_python_marketing_modules_do_not_hardcode_v19(self) -> None:
        roots = [
            ROOT / "ptt_meta" / "graph_insights.py",
            ROOT / "ptt_meta" / "campaign_write.py",
            ROOT / "ptt_meta" / "graph_tokens.py",
            ROOT / "ptt_meta" / "graph_capi.py",
            ROOT / "ptt_meta" / "graph_version.py",
            ROOT / "crm_facebook_leads.py",
            ROOT / "crm_lead_webhooks.py",
        ]
        hits: list[str] = []
        for path in roots:
            for line in path.read_text(encoding="utf-8").splitlines():
                if "v19.0" in line:
                    hits.append(f"{path.relative_to(ROOT)}: {line.strip()}")
        self.assertEqual(hits, [])


class TestAccountLocale(unittest.TestCase):
    def test_currency_from_account_meta_and_fixture(self) -> None:
        self.assertEqual(account_currency_code({"currency": "usd", "meta": {}}), "USD")
        self.assertEqual(account_currency_code({"meta": {"currency": "VND"}}), "VND")
        self.assertIsNone(account_currency_code({"meta": {}}))
        self.assertIsNone(account_currency_code({"currency": "USDX", "meta": {}}))

    def test_flag_off_keeps_vnd_and_utc_yesterday(self) -> None:
        self.assertEqual(insight_currency(USD_ACCOUNT, enabled=False), "VND")
        day, source = insights_performance_date(USD_ACCOUNT, BOUNDARY, enabled=False)
        self.assertEqual(day, date(2026, 1, 14))
        self.assertEqual(source, "utc_yesterday")
        vn_day, _vn_source = insights_performance_date(VND_ACCOUNT, BOUNDARY, enabled=False)
        self.assertEqual(vn_day, day)

    def test_flag_on_usd_and_vnd_and_date_boundary(self) -> None:
        self.assertEqual(insight_currency(USD_ACCOUNT, enabled=True), "USD")
        self.assertEqual(insight_currency(VND_ACCOUNT, enabled=True), "VND")
        self.assertIsNone(insight_currency({"meta": {}}, enabled=True))
        vn_day, vn_source = insights_performance_date(VND_ACCOUNT, BOUNDARY, enabled=True)
        us_day, us_source = insights_performance_date(USD_ACCOUNT, BOUNDARY, enabled=True)
        self.assertEqual((vn_day, vn_source), (date(2026, 1, 15), "account_timezone_yesterday"))
        self.assertEqual((us_day, us_source), (date(2026, 1, 14), "account_timezone_yesterday"))

    def test_unknown_timezone_does_not_assume_utc_plus_7(self) -> None:
        account = {"currency": "USD", "timezone_name": "Not/AZone", "meta": {}}
        day, source = insights_performance_date(account, BOUNDARY, enabled=True)
        self.assertEqual(day, date(2026, 1, 14))
        self.assertEqual(source, "utc_yesterday")

    def test_sync_record_follows_the_flag(self) -> None:
        from ptt_meta.insights_sync import sync_account_insights

        def _run(flag: str, account: dict) -> dict:
            saved: dict = {}

            def _save(record: dict) -> None:
                saved["record"] = record

            with patch.dict(os.environ, {CURRENCY_FLAG: flag}, clear=False):
                with patch("ptt_meta.insights_sync.upsert_daily_performance", side_effect=_save):
                    with patch("ptt_meta.insights_sync.count_crm_leads", return_value=0):
                        with patch("ptt_meta.insights_sync._hub_map_lookup", return_value=None):
                            with patch("ptt_meta.insights_sync.cache_account_locale") as cache:
                                with patch(
                                    "ptt_meta.insights_breakdown.sync_account_breakdown_insights",
                                    return_value={"ok": True, "skipped": True},
                                ):
                                    with patch("ptt_meta.insights_sync.record_audit") as audit:
                                        out = sync_account_insights(
                                            account,
                                            target_date=date(2026, 1, 14),
                                            stub=True,
                                        )
                                        return {
                                            "out": out,
                                            "record": saved.get("record"),
                                            "audit": audit.called,
                                            "cache": cache.called,
                                        }

        off = _run("0", USD_ACCOUNT)
        self.assertTrue(off["out"]["ok"])
        self.assertEqual(off["record"]["currency"], "VND")
        self.assertFalse(off["audit"])
        self.assertFalse(off["cache"])

        on_usd = _run("1", USD_ACCOUNT)
        self.assertEqual(on_usd["record"]["currency"], "USD")
        self.assertTrue(on_usd["audit"])
        self.assertTrue(on_usd["cache"])

        on_vnd = _run("1", VND_ACCOUNT)
        self.assertEqual(on_vnd["record"]["currency"], "VND")

        missing = _run("1", {"client_id": VND_ACCOUNT["client_id"], "external_account_id": "act_000001", "meta": {}})
        self.assertFalse(missing["out"]["ok"])
        self.assertEqual(missing["out"]["error"], "currency_unknown")
        self.assertIsNone(missing["record"])

    @patch("ptt_meta.insights_sync._update_sync_state")
    @patch("ptt_meta.insights_sync.pg_meta_insights_ready", return_value=True)
    @patch("ptt_meta.insights_sync.meta_insights_sync_enabled", return_value=True)
    @patch("ptt_meta.insights_sync._load_meta_accounts")
    @patch("ptt_meta.insights_sync.sync_account_insights")
    def test_job_uses_account_timezone_only_when_flag_on(
        self,
        sync_one: MagicMock,
        load_accounts: MagicMock,
        _enabled: MagicMock,
        _ready: MagicMock,
        _state: MagicMock,
    ) -> None:
        from ptt_meta.insights_sync import sync_meta_insights

        load_accounts.return_value = [VND_ACCOUNT, USD_ACCOUNT]
        sync_one.return_value = {"ok": True, "upserted": 1}

        class _Clock(datetime):
            @classmethod
            def now(cls, tz: timezone | None = None) -> datetime:  # type: ignore[override]
                return BOUNDARY if tz is None else BOUNDARY.astimezone(tz)

        with patch("ptt_meta.insights_sync.datetime", _Clock):
            with patch.dict(os.environ, {CURRENCY_FLAG: "0"}, clear=False):
                sync_meta_insights(compute_metrics=False)
            off_days = [call.kwargs["target_date"] for call in sync_one.call_args_list]
            sync_one.reset_mock()
            with patch.dict(os.environ, {CURRENCY_FLAG: "1"}, clear=False):
                sync_meta_insights(compute_metrics=False)
            on_days = [call.kwargs["target_date"] for call in sync_one.call_args_list]

        self.assertEqual(off_days, [date(2026, 1, 14), date(2026, 1, 14)])
        self.assertEqual(on_days, [date(2026, 1, 15), date(2026, 1, 14)])


class TestAccountLocaleMigrationSql(unittest.TestCase):
    def test_up_and_down_only_touch_new_columns(self) -> None:
        up = (ROOT / "docs/specs/2026-12-15-meta-agent-account-locale.sql").read_text(encoding="utf-8")
        down = (ROOT / "docs/specs/2026-12-15-meta-agent-account-locale.down.sql").read_text(encoding="utf-8")
        self.assertIn("ADD COLUMN IF NOT EXISTS currency", up)
        self.assertIn("ADD COLUMN IF NOT EXISTS timezone_name", up)
        self.assertIn("DROP COLUMN IF EXISTS timezone_name", down)
        self.assertIn("DROP COLUMN IF EXISTS currency", down)
        self.assertNotIn("DROP TABLE", up.upper())
        self.assertNotIn("DROP TABLE", down.upper())

    def test_up_down_up_on_test_db(self) -> None:
        try:
            import psycopg2
        except ImportError:
            self.skipTest("psycopg2 is not installed")
        url = os.environ.get("DATABASE_URL", "postgresql://ptt:ptt_dev@127.0.0.1:5433/rnosaidb")
        try:
            conn = psycopg2.connect(url, connect_timeout=2)
        except Exception as exc:
            self.skipTest(f"test database unavailable: {exc.__class__.__name__}")
        sql_up = (ROOT / "docs/specs/2026-12-15-meta-agent-account-locale.sql").read_text(encoding="utf-8")
        sql_down = (ROOT / "docs/specs/2026-12-15-meta-agent-account-locale.down.sql").read_text(encoding="utf-8")
        conn.autocommit = False
        try:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT 1 FROM information_schema.tables
                    WHERE table_schema = 'public' AND table_name = 'client_channel_accounts'
                    """
                )
                if cur.fetchone() is None:
                    self.skipTest("client_channel_accounts is not in the test database")
                for statement in _sql_statements(sql_up):
                    cur.execute(statement)
                self.assertTrue(_columns_present(cur))
                for statement in _sql_statements(sql_down):
                    cur.execute(statement)
                self.assertFalse(_columns_present(cur))
                for statement in _sql_statements(sql_up):
                    cur.execute(statement)
                self.assertTrue(_columns_present(cur))
        finally:
            conn.rollback()
            conn.close()


def _sql_statements(sql: str) -> list[str]:
    chunks: list[str] = []
    buf: list[str] = []
    for line in sql.splitlines():
        if line.strip().startswith("--"):
            continue
        buf.append(line)
        if line.rstrip().endswith(";"):
            text = "\n".join(buf).strip()
            if text:
                chunks.append(text)
            buf = []
    return chunks


def _columns_present(cur: object) -> bool:
    cur.execute(  # type: ignore[attr-defined]
        """
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'client_channel_accounts'
          AND column_name IN ('currency', 'timezone_name')
        """
    )
    names = {row[0] for row in cur.fetchall()}  # type: ignore[attr-defined]
    return names == {"currency", "timezone_name"}


if __name__ == "__main__":
    unittest.main()
