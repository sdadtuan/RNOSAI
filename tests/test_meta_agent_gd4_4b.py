"""GĐ4 4B unit tests: flags, score parsing, revenue order, age marks, PB-04/PB-11."""
from __future__ import annotations

import os
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from tests.meta_agent_net_guard import block_outbound_network
from ptt_meta.agent_flags import (
    crm_cpql_enabled,
    crm_kpi_recommend_enabled,
    crm_revenue_sync_enabled,
    crm_rule_score_enabled,
    gd4_flag_enabled,
    gd4_flag_names,
    k0_blocks_writes,
)
from ptt_meta.budget_recommend import _recommendations
from ptt_meta.crm_kpi_common import (
    clean_money,
    is_mature,
    lead_calendar_date,
    parse_lead_score,
    resolve_lead_timezone,
)
from ptt_meta.lead_rule_score import score_one_lead
from ptt_meta.rec_allocation import propose_allocation
from ptt_meta.rec_quality import propose_low_quality
from ptt_meta.revenue_attribution import compute_lead_revenue

ROOT = Path(__file__).resolve().parents[1]
FLAGS_DOC = ROOT / "docs/meta-agent-flags.md"
ENV_EXAMPLE = ROOT / "services/ptt-crm-api/.env.example"
TS_FLAGS = ROOT / "services/ptt-crm-api/src/meta-agent/meta-agent-flags.ts"

NEW_FLAGS = (
    "PTT_META_AGENT_CRM_CPQL_ENABLED",
    "PTT_META_AGENT_CRM_RULE_SCORE_ENABLED",
    "PTT_META_AGENT_CRM_REVENUE_SYNC_ENABLED",
    "PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED",
)
TENANT = "00000000-0000-4000-8000-00000000000a"
CLIENT = "00000000-0000-4000-8000-0000000000c1"


def _row(**kwargs):
    base = {
        "id": "a",
        "tenant_id": TENANT,
        "client_id": CLIENT,
        "ad_account_id": "act_000001",
        "level": "adset",
        "campaign_id": "camp-1",
        "cbo": False,
        "objective": "OUTCOME_LEADS",
        "currency": "VND",
        "budget_kind": "daily",
        "budget": 100_000,
        "cpl": 50,
        "results": 8,
        "learning": False,
        "hours_since_edit": 48,
    }
    base.update(kwargs)
    return base


class TestGd4bFlags(unittest.TestCase):
    def setUp(self) -> None:
        self._net = block_outbound_network()
        self._net.__enter__()

    def tearDown(self) -> None:
        self._net.__exit__(None, None, None)

    def test_new_flags_default_off_and_documented(self) -> None:
        names = gd4_flag_names()
        for name in NEW_FLAGS:
            self.assertIn(name, names)
            self.assertFalse(gd4_flag_enabled(name, {}))
        self.assertFalse(crm_cpql_enabled({}))
        self.assertFalse(crm_rule_score_enabled({}))
        self.assertFalse(crm_revenue_sync_enabled({}))
        self.assertFalse(crm_kpi_recommend_enabled({}))
        doc = FLAGS_DOC.read_text(encoding="utf-8")
        example = ENV_EXAMPLE.read_text(encoding="utf-8")
        ts = TS_FLAGS.read_text(encoding="utf-8")
        for name in NEW_FLAGS:
            self.assertIn(name, doc)
            self.assertIn(f"{name}=0", example)
            self.assertNotIn(f"{name}=1", example)
            self.assertIn(name, ts)

    def test_k0_unreadable_is_fail_closed(self) -> None:
        with patch("ptt_meta.agent_flags.kill_k0_engaged", side_effect=RuntimeError("k0")):
            self.assertTrue(k0_blocks_writes())


class TestScoreAndAge(unittest.TestCase):
    def setUp(self) -> None:
        self._net = block_outbound_network()
        self._net.__enter__()

    def tearDown(self) -> None:
        self._net.__exit__(None, None, None)

    def test_score_parse_ascii_range(self) -> None:
        self.assertEqual(parse_lead_score("80"), 80)
        self.assertEqual(parse_lead_score(79), 79)
        self.assertIsNone(parse_lead_score(None))
        self.assertIsNone(parse_lead_score("abc"))
        self.assertIsNone(parse_lead_score("101"))
        self.assertIsNone(parse_lead_score("-1"))
        self.assertIsNone(parse_lead_score("８０"))
        self.assertFalse(79 >= 80)
        self.assertTrue(80 >= 80)

    def test_age_marks(self) -> None:
        now = datetime(2026, 12, 29, 12, 0, tzinfo=timezone.utc)
        six = now - timedelta(days=6)
        seven = now - timedelta(days=7)
        twenty_nine = now - timedelta(days=29)
        thirty = now - timedelta(days=30)
        ninety = now - timedelta(days=90)
        over = now - timedelta(days=90, seconds=1)
        self.assertFalse(is_mature(six, 7, now))
        self.assertTrue(is_mature(seven, 7, now))
        self.assertFalse(is_mature(twenty_nine, 30, now))
        self.assertTrue(is_mature(thirty, 30, now))
        self.assertTrue((now - ninety) <= timedelta(days=90))
        self.assertTrue((now - over) > timedelta(days=90))

    def test_clean_money_keeps_sign_and_separators(self) -> None:
        self.assertEqual(clean_money("1.500.000"), 1500000)
        self.assertEqual(clean_money("1,500,000"), 1500000)
        self.assertEqual(clean_money("1500.50"), 1500.50)
        self.assertEqual(clean_money("0.500"), 0.5)
        self.assertEqual(clean_money("1.200.000"), 1200000)
        self.assertIsNone(clean_money("-1500"))
        self.assertIsNone(clean_money(-20))
        self.assertIsNone(clean_money("1500 VND"))
        self.assertIsNone(clean_money("abc"))

    def test_lead_calendar_date_uses_account_timezone(self) -> None:
        stamp = datetime(2026, 12, 10, 19, 0, tzinfo=timezone.utc)
        self.assertEqual(lead_calendar_date(stamp, "Asia/Ho_Chi_Minh").isoformat(), "2026-12-11")
        self.assertEqual(lead_calendar_date(stamp, "America/Los_Angeles").isoformat(), "2026-12-10")
        self.assertEqual(resolve_lead_timezone("", "Not/AZone"), "Asia/Ho_Chi_Minh")
        self.assertEqual(lead_calendar_date(stamp).isoformat(), "2026-12-11")
        up_4a = (ROOT / "docs/specs/2027-01-02-meta-agent-gd4-4a-crm-attribution.sql").read_text(encoding="utf-8")
        down_4a = (ROOT / "docs/specs/2027-01-02-meta-agent-gd4-4a-crm-attribution.down.sql").read_text(encoding="utf-8")
        up_4b = (ROOT / "docs/specs/2027-01-03-meta-agent-gd4-4b-cpql-revenue.sql").read_text(encoding="utf-8")
        down_4b = (ROOT / "docs/specs/2027-01-03-meta-agent-gd4-4b-cpql-revenue.down.sql").read_text(encoding="utf-8")
        self.assertNotIn("ptt_meta_lead_timezone", up_4a)
        self.assertNotIn("ptt_meta_iana_timezone", up_4a)
        self.assertNotIn("ptt_meta_lead_timezone", down_4a)
        self.assertIn("CREATE OR REPLACE FUNCTION public.ptt_meta_lead_timezone", up_4b)
        self.assertIn("DROP FUNCTION IF EXISTS ptt_meta_lead_timezone", down_4b)

    def test_rule_score_matches_lead_ads_scorer(self) -> None:
        from crm_lead_scoring import score_lead
        from crm_lead_store import classify_level

        lead = {
            "source": "facebook",
            "phone": "0900000001",
            "email": "lead@example.test",
            "full_name": "Lead Test",
            "status": "new",
            "meta_json": {"need": "web", "product_interest": "ads", "region": "hcm"},
        }
        direct = score_lead(
            None,
            source="facebook",
            phone="0900000001",
            email="lead@example.test",
            need="web",
            product_interest="ads",
            region="hcm",
            full_name="Lead Test",
            meta=lead["meta_json"],
            activity_count=0,
        )
        scored = score_one_lead(lead, config_conn=None)
        self.assertEqual(scored["lead_score"], int(direct["score"]))
        self.assertEqual(scored["lead_level"], classify_level(int(direct["score"]), status="new", conn=None))


class TestRevenueOrder(unittest.TestCase):
    def setUp(self) -> None:
        self._net = block_outbound_network()
        self._net.__enter__()

    def tearDown(self) -> None:
        self._net.__exit__(None, None, None)

    def test_active_contracts_win_and_do_not_stack(self) -> None:
        out = compute_lead_revenue(
            contracts=[
                {"id": 1, "status": "active", "amount_vnd": 100, "billing_type": "one_off"},
                {"id": 2, "status": "draft", "amount_vnd": 999, "billing_type": "one_off"},
                {"id": 3, "status": "active", "amount_vnd": 50, "billing_type": "one_off"},
            ],
            case={"id": 9, "pipeline_stage": "chot", "deal_value_vnd": 800},
            lead_status="chot",
            meta={"deal_value_vnd": 700},
            case_owner_lead_id=1,
            lead_id=1,
        )
        self.assertEqual(out["source_type"], "contract")
        self.assertEqual(out["amount_vnd"], 150)
        self.assertEqual(out["status"], "counted")

    def test_contracts_without_active_are_zero(self) -> None:
        out = compute_lead_revenue(
            contracts=[{"id": 1, "status": "cancelled", "amount_vnd": 100, "billing_type": "one_off"}],
            case={"id": 9, "pipeline_stage": "chot", "deal_value_vnd": 800},
            lead_status="chot",
            meta={"deal_value_vnd": 700},
            case_owner_lead_id=1,
            lead_id=1,
        )
        self.assertEqual(out["amount_vnd"], 0)
        self.assertEqual(out["reason"], "no_active_contract")

    def test_case_beats_lead_meta(self) -> None:
        out = compute_lead_revenue(
            contracts=[],
            case={"id": 9, "pipeline_stage": "chot", "deal_value_vnd": 800},
            lead_status="post_sale",
            meta={"deal_value_vnd": 700},
            case_owner_lead_id=1,
            lead_id=1,
        )
        self.assertEqual(out["source_type"], "case")
        self.assertEqual(out["amount_vnd"], 800)

    def test_lead_meta_when_won(self) -> None:
        out = compute_lead_revenue(
            contracts=[],
            case=None,
            lead_status="won",
            meta={"deal_value": "1.200.000"},
            case_owner_lead_id=None,
            lead_id=1,
        )
        self.assertEqual(out["source_type"], "lead_meta")
        self.assertEqual(out["amount_vnd"], 1200000)


class TestPlaybooksAndBudget(unittest.TestCase):
    def setUp(self) -> None:
        self._net = block_outbound_network()
        self._net.__enter__()
        self._old = {name: os.environ.get(name) for name in (*NEW_FLAGS, "PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED")}

    def tearDown(self) -> None:
        for name, value in self._old.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
        self._net.__exit__(None, None, None)

    def test_pb04_keeps_cpl_when_cpql_missing(self) -> None:
        os.environ["PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED"] = "1"
        rows = propose_allocation(
            [_row(id="best", cpl=20, budget=100_000), _row(id="worst", cpl=80, budget=100_000)],
            tenant_id=TENANT,
        )
        self.assertEqual(rows[0]["metric"], "CPL nền tảng")

    def test_pb04_ranks_official_cpql_when_complete(self) -> None:
        os.environ["PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED"] = "1"
        rows = propose_allocation(
            [
                _row(id="best", cpl=80, cpql=20, budget=100_000),
                _row(id="worst", cpl=20, cpql=90, budget=100_000),
            ],
            tenant_id=TENANT,
        )
        self.assertEqual(rows[0]["metric"], "CPQL chính thức")
        self.assertEqual(rows[0]["metric_branch"], "FR-6.27 (2)")

    def test_pb11_missing_target_and_flag_off(self) -> None:
        os.environ.pop("PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED", None)
        self.assertEqual(propose_low_quality([{"id": "a", "cpql": 90, "cpl": 10, "target_cpl": 20}], tenant_id=TENANT), [])
        os.environ["PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED"] = "1"
        skipped = propose_low_quality(
            [{"id": "a", "tenant_id": TENANT, "client_id": CLIENT, "cpql": 90, "cpl": 10, "target_cpl": 20}],
            tenant_id=TENANT,
        )
        self.assertEqual(skipped[0]["reason"], "cpql_target_missing")
        found = propose_low_quality(
            [
                {
                    "id": "a",
                    "tenant_id": TENANT,
                    "client_id": CLIENT,
                    "cpql": 90,
                    "target_cpql": 50,
                    "cpl": 10,
                    "target_cpl": 20,
                }
            ],
            tenant_id=TENANT,
        )
        self.assertEqual(found[0]["max_level"], "L1")
        self.assertFalse(found[0]["auto_apply"])

    def test_budget_flag_off_matches_cpl_path(self) -> None:
        os.environ.pop("PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED", None)
        rows = [
            ("c1", "A", "Client", "camp", "Camp", 210, 3, 0, 100, 3),
        ]
        recs = _recommendations(rows, 15, 10, 1.15, 0.85)
        self.assertTrue(recs)
        self.assertNotIn("crm_kpi_status", recs[0])

    def test_budget_does_not_use_provisional_roas(self) -> None:
        os.environ["PTT_META_AGENT_CRM_KPI_RECOMMEND_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_CRM_VALUE_SPLIT_ENABLED"] = "1"
        rows = [
            ("c1", "A", "Client", "camp", "Camp", 300, 4, 900, 100, 3, 0),
        ]
        recs = _recommendations(rows, 15, 10, 1.15, 0.85, mature_roas={"camp": {"has_mature": False, "roas": None}})
        self.assertTrue(recs)
        self.assertEqual(recs[0]["crm_kpi_status"], "provisional")
        self.assertEqual(recs[0]["recommendation_type"], "increase_budget")
