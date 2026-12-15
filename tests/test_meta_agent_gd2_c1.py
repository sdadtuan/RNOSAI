"""C1 recommendation engine. No Meta write and no change request."""
from __future__ import annotations

import os
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from ptt_meta.audit_stub import ListAuditSink, set_audit_sink
from ptt_meta.budget_recommend import recommend_budget_change
from ptt_meta.recommendations import (
    RecommendationError,
    RecommendationStore,
    build_budget_recommendation,
    confidence_for,
    decide_feedback,
    publish_budget_source,
    refresh_status,
    save_recommendation,
    acceptance_kpi,
)

ROOT = Path(__file__).resolve().parents[1]
TENANT_A = "00000000-0000-4000-8000-00000000000a"
TENANT_B = "00000000-0000-4000-8000-00000000000b"
CLIENT_A = "00000000-0000-4000-8000-0000000000c1"
NOW = datetime(2026, 12, 15, tzinfo=timezone.utc)


def _source() -> dict:
    return {
        "client_id": CLIENT_A,
        "external_campaign_id": "camp-1",
        "recommendation_type": "decrease_budget",
        "current_daily_spend_vnd": 100000,
        "suggested_daily_budget_vnd": 85000,
        "change_pct": -15,
        "rationale": "CPL cao",
        "date_from": "2026-12-01",
        "date_to": "2026-12-14",
    }


class TestRecommendations(unittest.TestCase):
    def setUp(self) -> None:
        self.sink = ListAuditSink()
        set_audit_sink(self.sink)
        self._flag = os.environ.get("PTT_META_AGENT_RECOMMENDATIONS_ENABLED")
        os.environ["PTT_META_AGENT_RECOMMENDATIONS_ENABLED"] = "1"

    def tearDown(self) -> None:
        set_audit_sink(type(self.sink)())
        from ptt_meta.audit_stub import NullAuditSink

        set_audit_sink(NullAuditSink())
        if self._flag is None:
            os.environ.pop("PTT_META_AGENT_RECOMMENDATIONS_ENABLED", None)
        else:
            os.environ["PTT_META_AGENT_RECOMMENDATIONS_ENABLED"] = self._flag

    def test_idempotent_save_and_weak_before_after_label(self) -> None:
        store = RecommendationStore()
        row = build_budget_recommendation(_source(), tenant_id=TENANT_A, ad_account_id="act_000001", now=NOW)
        self.assertEqual(row.risk_level, "chua_cau_hinh")
        self.assertEqual(row.client_id, CLIENT_A)
        self.assertEqual(row.confidence, "thấp")
        self.assertEqual(row.weak_label, "chỉ báo yếu")
        self.assertEqual(confidence_for("before_after"), ("thấp", "chỉ báo yếu"))
        self.assertEqual(confidence_for("other"), ("thấp", None))
        first = save_recommendation(store, row)
        again = save_recommendation(store, build_budget_recommendation(_source(), tenant_id=TENANT_A, ad_account_id="act_000001", now=NOW))
        self.assertEqual(first.id, again.id)
        self.assertEqual(len(store.list_for(TENANT_A)), 1)

    def test_expiry_and_data_change(self) -> None:
        row = build_budget_recommendation(_source(), tenant_id=TENANT_A, ad_account_id="act_000001", now=NOW)
        refresh_status(row, NOW + timedelta(hours=24))
        self.assertEqual(row.status, "hết hạn")
        fresh = build_budget_recommendation(_source(), tenant_id=TENANT_A, ad_account_id="act_000001", now=NOW)
        refresh_status(fresh, NOW, fingerprint="changed")
        self.assertEqual(fresh.status, "hết hạn")

    def test_accept_is_manual_and_does_not_open_a_write_request(self) -> None:
        store = RecommendationStore()
        row = save_recommendation(store, build_budget_recommendation(_source(), tenant_id=TENANT_A, ad_account_id="act_000001", now=NOW))
        item = decide_feedback(store, tenant_id=TENANT_A, recommendation_id=row.id, decision="accept", decided_by="staff-ops", now=NOW)
        self.assertEqual(row.status, "accepted_manual")
        self.assertEqual(item.manual_task["waiting_on"], "Q-N2")
        self.assertEqual(store.write_requests, [])
        source = (ROOT / "ptt_meta/recommendations.py").read_text(encoding="utf-8")
        self.assertNotIn("campaign_write_requests", source)

    def test_reject_requires_a_reason_and_tenant_is_isolated(self) -> None:
        store = RecommendationStore()
        row = save_recommendation(store, build_budget_recommendation(_source(), tenant_id=TENANT_A, ad_account_id="act_000001", now=NOW))
        other = build_budget_recommendation(_source(), tenant_id=TENANT_B, ad_account_id="act_000001", now=NOW)
        save_recommendation(store, other)
        with self.assertRaises(Exception) as raised:
            decide_feedback(store, tenant_id=TENANT_A, recommendation_id=row.id, decision="reject", decided_by="staff-ops", now=NOW)
        self.assertEqual(raised.exception.code, "reason_required")
        self.assertEqual(len(store.list_for(TENANT_A)), 1)
        self.assertIsNone(store.by_id(TENANT_B, row.id))
        with self.assertRaises(RecommendationError) as blocked:
            decide_feedback(
                store,
                tenant_id=TENANT_B,
                recommendation_id=row.id,
                decision="accept",
                decided_by="staff-b",
                now=NOW,
            )
        self.assertEqual(blocked.exception.code, "not_found")

    def test_kpi_counts_edit_accept(self) -> None:
        store = RecommendationStore()
        row = save_recommendation(store, build_budget_recommendation(_source(), tenant_id=TENANT_A, ad_account_id="act_000001", now=NOW))
        decide_feedback(store, tenant_id=TENANT_A, recommendation_id=row.id, decision="edit_accept", decided_by="staff-ops", now=NOW)
        kpi = acceptance_kpi(store, TENANT_A)
        self.assertEqual(kpi[0]["accepted"], 1)
        self.assertEqual(kpi[0]["rate"], 1.0)
        self.assertEqual(kpi[0]["playbook_code"], "FR-6.1")

    def test_flag_off_does_not_ingest_or_change_the_budget_shape(self) -> None:
        os.environ["PTT_META_AGENT_RECOMMENDATIONS_ENABLED"] = "0"
        pure = recommend_budget_change(
            avg_daily_spend=1_000_000,
            cpl=150_000,
            target_cpl=100_000,
            leads=3,
            roas=1.5,
            decrease_pct=15,
            increase_pct=10,
            cpl_over_ratio=1.15,
            cpl_under_ratio=0.85,
        )
        self.assertEqual(pure["recommendation_type"], "decrease_budget")
        payload = {"recommendations": [_source()], "count": 1}
        before = dict(payload)
        store = RecommendationStore()
        publish_budget_source(payload, store, tenant_id=TENANT_A)
        self.assertEqual(payload, before)
        self.assertEqual(store.list_for(TENANT_A), [])

    def test_migration_sql_forces_rls_and_round_trips(self) -> None:
        up = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-recommendations.sql").read_text(encoding="utf-8")
        down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-recommendations.down.sql").read_text(encoding="utf-8")
        self.assertIn("FORCE ROW LEVEL SECURITY", up)
        self.assertIn("tenant_id          UUID NOT NULL", up)
        self.assertIn("client_id          UUID NOT NULL", up)
        self.assertIn("UNIQUE (tenant_id, idempotency_key)", up)
        self.assertIn("ON DELETE RESTRICT", up)
        self.assertIn("CHECK (status IN", up)
        self.assertIn("CHECK (confidence IN", up)
        self.assertIn("CHECK (decision IN", up)
        self.assertIn("CHECK (risk_level IN ('chua_cau_hinh', 'R2', 'R3', 'R4'))", up)
        self.assertIn("idx_meta_recommendations_list", up)
        self.assertIn("idx_meta_recommendation_feedback_rec", up)
        self.assertIn("DROP TABLE IF EXISTS meta_recommendations", down)
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL")
        if not url:
            return
        try:
            import psycopg2
        except ImportError:
            return
        conn = psycopg2.connect(url)
        conn.autocommit = True
        try:
            with conn.cursor() as cur:
                cur.execute(down)
                cur.execute(up)
                cur.execute("SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE relname = 'meta_recommendations'")
                self.assertEqual(cur.fetchone()[0], True)
                cur.execute(down)
                cur.execute("SELECT to_regclass('public.meta_recommendations')")
                self.assertIsNone(cur.fetchone()[0])
                cur.execute(up)
                cur.execute("SELECT to_regclass('public.meta_recommendations')")
                self.assertIsNotNone(cur.fetchone()[0])
                cur.execute(down)
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
