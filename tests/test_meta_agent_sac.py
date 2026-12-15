"""B16 SAC audit. Rules read the country list from policy."""
from __future__ import annotations

import os
import unittest

from ptt_meta.sac_audit import approve_declaration, evaluate_sac, parse_campaign_sac, save_declaration, load_declaration
from ptt_meta.sac_policy import SAC_FLAG, default_policy, sac_audit_enabled
from tests.meta_agent_env import restored_env

TENANT_A = "00000000-0000-4000-8000-0000000000a1"
TENANT_B = "00000000-0000-4000-8000-0000000000b2"
CLIENT = "00000000-0000-4000-8000-0000000000c1"


def _client(**extra):
    base = {"id": "khach", "sac_categories": ["HOUSING"], "advertiser_country": "VN"}
    base.update(extra)
    return base


def _campaign(**extra):
    base = {"id": "camp", "declared": ["NONE"], "countries": ["VN"], "category_country": "", "worldwide": False}
    base.update(extra)
    return base


class TestSacRules(unittest.TestCase):
    def tearDown(self) -> None:
        os.environ.pop(SAC_FLAG, None)

    def test_flag_off_skips(self) -> None:
        self.assertFalse(sac_audit_enabled())
        outcome = evaluate_sac(_client(), [_campaign()], default_policy())
        self.assertTrue(outcome["skipped"])
        self.assertEqual(outcome["findings"], [])

    def test_positive_and_negative_cases(self) -> None:
        os.environ[SAC_FLAG] = "1"
        policy = default_policy()
        self.assertIn("DE", policy["restricted_countries"])
        self.assertEqual(policy["version"], "2026-12-14")
        quiet = evaluate_sac(_client(), [_campaign()], policy)
        self.assertFalse(any(row["code"].startswith("AUD-35") for row in quiet["findings"]))
        germany = evaluate_sac(_client(), [_campaign(countries=["VN", "DE"])], policy)
        self.assertIn("AUD-35a", {row["code"] for row in germany["findings"]})
        united = evaluate_sac(_client(advertiser_country="US"), [_campaign()], policy)
        self.assertIn("AUD-35a", {row["code"] for row in united["findings"]})
        missing_country = evaluate_sac(
            _client(),
            [_campaign(declared=["HOUSING"], category_country="", countries=["VN"])],
            policy,
        )
        self.assertIn("AUD-35b", {row["code"] for row in missing_country["findings"]})
        credit = evaluate_sac(_client(), [_campaign(declared=["CREDIT"], countries=["VN"])], policy)
        self.assertIn("AUD-35c", {row["code"] for row in credit["findings"]})
        other = evaluate_sac(
            _client(),
            [_campaign(declared=["EMPLOYMENT"], category_country="VN", countries=["VN"])],
            policy,
        )
        self.assertIn("AUD-35d", {row["code"] for row in other["findings"]})
        narrow = dict(policy)
        narrow["restricted_countries"] = ["XX"]
        moved = evaluate_sac(_client(), [_campaign(countries=["VN", "DE"])], narrow)
        self.assertNotIn("AUD-35a", {row["code"] for row in moved["findings"]})
        unknown = evaluate_sac(_client(advertiser_country=None), [_campaign()], policy)
        notes = {row["code"]: row["evidence"] for row in unknown["findings"]}
        self.assertEqual(notes.get("advertiser_country"), "cần người xác nhận")
        self.assertNotIn("AUD-35a", notes)
        reason = evaluate_sac(_client(), [_campaign()], policy, decisions=[])
        self.assertIn("AUD-21", {row["code"] for row in reason["findings"]})
        self.assertIn("chưa có lý do", " ".join(row["evidence"] for row in reason["findings"]))
        self.assertEqual(set(quiet["skipped_parts"]), {"AUD-35e", "AUD-35f"})
        parsed = parse_campaign_sac(
            {"id": "c1", "special_ad_categories": ["HOUSING"], "special_ad_category_country": "VN", "geo_locations": {"countries": ["VN"]}}
        )
        self.assertEqual(parsed["declared"], ["HOUSING"])
        self.assertFalse(parsed["writes_meta"])

    def test_declarer_cannot_self_approve(self) -> None:
        denied = approve_declaration(declared_by="am", approver_id="am", caps=["meta_campaign_write:approve_high"])
        self.assertEqual(denied["error"], "creator_cannot_approve")
        allowed = approve_declaration(declared_by="am", approver_id="approver", caps=["meta_campaign_write:approve_high"])
        self.assertTrue(allowed["ok"])


class TestSacRows(unittest.TestCase):
    def test_declaration_is_stored_and_tenant_isolated(self) -> None:
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL", "").strip()
        if not url:
            self.skipTest("PTT_META_TENANT_TEST_DATABASE_URL is not set")
        import psycopg2

        conn = psycopg2.connect(url, connect_timeout=3)
        conn.autocommit = True
        with conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE meta_client_context (
                    id uuid PRIMARY KEY, tenant_id uuid NOT NULL, client_id uuid NOT NULL,
                    sac_categories jsonb NOT NULL, advertiser_country text, declared_by text NOT NULL,
                    status text NOT NULL, created_at timestamptz NOT NULL DEFAULT NOW()
                )
                """
            )
            cur.execute("ALTER TABLE meta_client_context ENABLE ROW LEVEL SECURITY")
            cur.execute("ALTER TABLE meta_client_context FORCE ROW LEVEL SECURITY")
            cur.execute(
                """
                CREATE POLICY ptt_meta_tenant_meta_client_context ON meta_client_context USING (
                    current_setting('app.meta_tenant_rls', true) IS DISTINCT FROM 'on'
                    OR (
                        COALESCE(current_setting('app.tenant_id', true), '') <> ''
                        AND tenant_id::text = current_setting('app.tenant_id', true)
                    )
                )
                """
            )
        try:
            save_declaration(conn, tenant_id=TENANT_A, client_id=CLIENT, categories=["HOUSING"], advertiser_country="VN", declared_by="am")
            save_declaration(conn, tenant_id=TENANT_B, client_id=CLIENT, categories=["NONE"], advertiser_country="VN", declared_by="am")
            with conn.cursor() as cur:
                cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', false)")
                cur.execute("SELECT set_config('app.tenant_id', %s, false)", (TENANT_A,))
            visible = load_declaration(conn, TENANT_A, CLIENT)
            self.assertEqual(visible["sac_categories"], ["HOUSING"])
            hidden = load_declaration(conn, TENANT_B, CLIENT)
            self.assertIsNone(hidden)
        finally:
            conn.autocommit = True
            with conn.cursor() as cur:
                cur.execute("DROP TABLE IF EXISTS meta_client_context CASCADE")
            conn.close()
