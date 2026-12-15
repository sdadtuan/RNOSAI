"""B5: MetaGateway reads, quota, and KPI target fallback."""
from __future__ import annotations

import json
import os
import unittest
import urllib.error
from dataclasses import asdict
from pathlib import Path
from unittest.mock import patch

from ptt_meta.gateway import (
    GATEWAY_FLAG,
    block_seconds,
    classify_graph_error,
    recorded_calls,
    reset_gateway_state,
    set_clock,
    set_transport,
)
from ptt_meta.graph_insights import fetch_ad_account, fetch_campaign_insights
from ptt_meta.kpi_targets import prefer_target_cpl, prefer_target_cpa

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs/specs/2026-12-15-meta-agent-gateway.sql"
DOWN = ROOT / "docs/specs/2026-12-15-meta-agent-gateway.down.sql"
VAULT_TOKEN = "vault-secret-token-value"
CALLER_TOKEN = "caller-token-must-not-be-used"
TENANT = "00000000-0000-4000-8000-000000000001"


def _account() -> dict:
    return {
        "tenant_id": TENANT,
        "access_tier": "limited",
        "external_account_id": "act_100",
    }


class TestGatewayReads(unittest.TestCase):
    def setUp(self) -> None:
        reset_gateway_state()
        set_clock(lambda: 1_000.0)
        self._version = patch.dict(os.environ, {"PTT_META_GRAPH_VERSION": "v22.0"}, clear=False)
        self._version.start()

    def tearDown(self) -> None:
        self._version.stop()
        reset_gateway_state()
        set_clock(None)

    def _assert_no_secret(self, *chunks: str) -> None:
        blob = "\n".join(chunks)
        self.assertNotIn(VAULT_TOKEN, blob)
        self.assertNotIn(CALLER_TOKEN, blob)

    def test_flag_off_keeps_the_old_graph_get(self) -> None:
        opened: list[str] = []

        def _open(url: object, timeout: int = 30) -> None:
            opened.append(str(getattr(url, "full_url", url)))
            raise urllib.error.URLError("blocked-in-test")

        def _transport(_url: str) -> tuple[int, dict]:
            raise AssertionError("gateway transport must stay unused")

        set_transport(_transport)
        with patch.dict(os.environ, {GATEWAY_FLAG: "0"}, clear=False):
            with patch("ptt_meta.graph_insights.urllib.request.urlopen", _open):
                rows, err = fetch_campaign_insights(
                    ad_account_id="act_100",
                    access_token=CALLER_TOKEN,
                    since="2026-01-01",
                    until="2026-01-01",
                )
        self.assertEqual(rows, [])
        self.assertTrue(err)
        self.assertEqual(len(opened), 1)
        self.assertIn("graph.facebook.com", opened[0])
        self.assertEqual(recorded_calls(), [])

    def test_success_and_errors_do_not_log_the_token(self) -> None:
        bodies = [
            {"data": [{"campaign_id": "c1", "campaign_name": "N", "date_start": "2026-01-01", "spend": "1"}]},
            {"error": {"code": 4, "error_subcode": 1504022, "message": VAULT_TOKEN}},
            {"error": {"code": 80004, "message": VAULT_TOKEN}},
            {"error": {"code": 613, "error_subcode": 4841018, "message": VAULT_TOKEN}},
            {"error": {"code": 190, "message": "expired " + VAULT_TOKEN}},
            {"currency": "USD", "timezone_name": "Asia/Ho_Chi_Minh", "account_status": 1},
        ]

        def transport(url: str) -> tuple[int, dict]:
            self.assertIn(VAULT_TOKEN, url)
            self.assertNotIn(CALLER_TOKEN, url)
            return 200, bodies.pop(0)

        set_transport(transport)
        with patch.dict(os.environ, {GATEWAY_FLAG: "1", "PTT_META_GATEWAY_QUOTA_POINTS": "10"}, clear=False):
            with patch("ptt_meta.token_vault.resolve_meta_access_token", return_value=VAULT_TOKEN):
                with self.assertLogs("ptt_meta.gateway", level="WARNING") as logs:
                    rows, err = fetch_campaign_insights(
                        ad_account_id="act_100",
                        access_token=CALLER_TOKEN,
                        since="2026-01-01",
                        until="2026-01-01",
                        account=_account(),
                    )
                    self.assertIsNone(err)
                    self.assertEqual(rows[0]["external_campaign_id"], "c1")
                    for expected in ("E_RATE_LIMIT", "E_RATE_LIMIT", "E_EDIT_TOO_SOON", "E_AUTH"):
                        _rows, got = fetch_campaign_insights(
                            ad_account_id="act_100",
                            access_token=CALLER_TOKEN,
                            since="2026-01-01",
                            until="2026-01-01",
                            account=_account(),
                        )
                        self.assertEqual(got, expected)
                    account_row, account_err = fetch_ad_account(
                        ad_account_id="act_100",
                        access_token=CALLER_TOKEN,
                        account=_account(),
                    )
                    self.assertIsNone(account_err)
                    self.assertEqual(account_row.get("currency"), "USD")
                    __import__("logging").getLogger("ptt_meta.gateway").warning("gateway test marker")
        dumped = json.dumps([asdict(row) for row in recorded_calls()])
        self._assert_no_secret(dumped, "\n".join(logs.output))
        edit = next(row for row in recorded_calls() if row.internal_error == "E_EDIT_TOO_SOON")
        self.assertEqual(edit.backoff_seconds, 30)
        rate = next(row for row in recorded_calls() if row.error_code == "80004")
        self.assertEqual(rate.backoff_seconds, block_seconds("limited", "rate"))
        self.assertEqual(rate.backoff_seconds, 300)
        auth = next(row for row in recorded_calls() if row.internal_error == "E_AUTH")
        self.assertIsNone(auth.backoff_seconds)

    def test_quota_stops_the_second_read(self) -> None:
        calls = {"n": 0}

        def transport(_url: str) -> tuple[int, dict]:
            calls["n"] += 1
            return 200, {"data": []}

        set_transport(transport)
        with patch.dict(os.environ, {GATEWAY_FLAG: "1", "PTT_META_GATEWAY_QUOTA_POINTS": "1"}, clear=False):
            with patch("ptt_meta.token_vault.resolve_meta_access_token", return_value=VAULT_TOKEN):
                fetch_campaign_insights(
                    ad_account_id="act_100",
                    access_token=CALLER_TOKEN,
                    since="2026-01-01",
                    until="2026-01-01",
                    account=_account(),
                )
                _rows, err = fetch_campaign_insights(
                    ad_account_id="act_100",
                    access_token=CALLER_TOKEN,
                    since="2026-01-01",
                    until="2026-01-01",
                    account=_account(),
                )
        self.assertEqual(calls["n"], 1)
        self.assertEqual(err, "E_QUOTA_EXHAUSTED")

    def test_missing_tier_does_not_call_graph(self) -> None:
        def transport(_url: str) -> tuple[int, dict]:
            raise AssertionError("transport")

        set_transport(transport)
        account = _account()
        account["access_tier"] = ""
        with patch.dict(os.environ, {GATEWAY_FLAG: "1", "PTT_META_GATEWAY_QUOTA_POINTS": ""}, clear=False):
            _rows, err = fetch_campaign_insights(
                ad_account_id="act_100",
                access_token=CALLER_TOKEN,
                since="2026-01-01",
                until="2026-01-01",
                account=account,
            )
        self.assertEqual(err, "E_QUOTA_EXHAUSTED")


class TestKpiFallback(unittest.TestCase):
    def test_kpi_row_wins_and_hub_column_remains_the_fallback(self) -> None:
        value, source = prefer_target_cpl({"target_cpl": 12, "target_cpa": 4}, 99)
        self.assertEqual((value, source), (12, "meta_kpi_targets"))
        self.assertEqual(prefer_target_cpa({"target_cpl": 12, "target_cpa": 4}), 4)
        value, source = prefer_target_cpl(None, 80)
        self.assertEqual((value, source), (80, "hub_campaign_map"))
        self.assertEqual(prefer_target_cpl({"target_cpl": None}, None), (None, None))

    def test_migration_has_targets_and_a_down_script(self) -> None:
        up = UP.read_text(encoding="utf-8")
        down = DOWN.read_text(encoding="utf-8")
        self.assertIn("target_cpl", up)
        self.assertIn("target_cpa", up)
        self.assertIn("meta_api_calls", up)
        self.assertNotIn("DROP COLUMN", up)
        self.assertIn("DROP TABLE IF EXISTS meta_kpi_targets", down)
        self.assertNotIn("DROP COLUMN", down.upper())


class TestGatewayMigration(unittest.TestCase):
    def test_up_down_on_the_throwaway_database(self) -> None:
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL", "").strip()
        if not url:
            self.skipTest("PTT_META_TENANT_TEST_DATABASE_URL is not set")
        import psycopg2

        from tests.test_meta_agent_tenant_scope import DOWN as TENANT_DOWN
        from tests.test_meta_agent_tenant_scope import UP as TENANT_UP
        from tests.test_meta_agent_tenant_scope import _bootstrap, _exec_file

        conn = psycopg2.connect(url, connect_timeout=3)
        conn.autocommit = False
        try:
            with conn.cursor() as cur:
                cur.execute("DROP TABLE IF EXISTS meta_kpi_targets")
                cur.execute("DROP TABLE IF EXISTS meta_ad_account_settings")
                cur.execute("DROP TABLE IF EXISTS meta_api_calls")
                cur.execute("DROP TABLE IF EXISTS clients CASCADE")
                cur.execute("DROP TABLE IF EXISTS client_channel_accounts CASCADE")
                cur.execute("DROP TABLE IF EXISTS daily_performance CASCADE")
                cur.execute("DROP TABLE IF EXISTS meta_alerts CASCADE")
                cur.execute("DROP TABLE IF EXISTS campaign_write_requests CASCADE")
                cur.execute("DROP TABLE IF EXISTS meta_report_schedules CASCADE")
                cur.execute("DROP TABLE IF EXISTS tenants CASCADE")
                _bootstrap(cur)
                cur.execute("SELECT set_config('app.default_tenant_id', %s, false)", (TENANT,))
                _exec_file(cur, TENANT_UP)
                _exec_file(cur, UP)
                cur.execute(
                    """
                    SELECT table_name FROM information_schema.columns
                    WHERE table_schema = 'public' AND column_name = 'tenant_id'
                      AND table_name IN ('meta_api_calls', 'meta_ad_account_settings', 'meta_kpi_targets')
                    """
                )
                self.assertEqual(
                    {row[0] for row in cur.fetchall()},
                    {"meta_api_calls", "meta_ad_account_settings", "meta_kpi_targets"},
                )
                _exec_file(cur, DOWN)
                cur.execute("SELECT to_regclass('public.meta_kpi_targets')")
                self.assertIsNone(cur.fetchone()[0])
                _exec_file(cur, UP)
                cur.execute("SELECT to_regclass('public.meta_api_calls')")
                self.assertIsNotNone(cur.fetchone()[0])
                _exec_file(cur, DOWN)
                _exec_file(cur, TENANT_DOWN)
        finally:
            conn.rollback()
            conn.close()


class TestErrorCodes(unittest.TestCase):
    def test_appendix_d_codes(self) -> None:
        self.assertEqual(classify_graph_error({"error": {"code": 4, "error_subcode": 1504022}})[0], "E_RATE_LIMIT")
        self.assertEqual(classify_graph_error({"error": {"code": 80004}})[0], "E_RATE_LIMIT")
        self.assertEqual(classify_graph_error({"error": {"code": 613, "error_subcode": 4841018}})[0], "E_EDIT_TOO_SOON")
        self.assertEqual(classify_graph_error({"error": {"code": 190}})[0], "E_AUTH")
