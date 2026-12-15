"""L0/L1 only. A raise needs two people. Pins stay inside one tenant and client."""
from __future__ import annotations

import os
import unittest
from datetime import datetime, timezone
from pathlib import Path

from ptt_meta.autonomy import (
    AutonomyStore,
    add_pin,
    confirm_level,
    configure_playbook,
    effective_level,
    request_level,
    set_auto_cap,
)
from ptt_meta.rec_pause import pinned_object_ids, propose_pauses

ROOT = Path(__file__).resolve().parents[1]
TENANT_A = "00000000-0000-4000-8000-00000000000a"
TENANT_B = "00000000-0000-4000-8000-00000000000b"
CLIENT_A = "00000000-0000-4000-8000-0000000000c1"
CLIENT_B = "00000000-0000-4000-8000-0000000000c2"


def _adset(object_id: str) -> dict:
    return {
        "id": object_id,
        "campaign_id": "camp-1",
        "status": "active",
        "spend": 100,
        "target_cpl": 10,
        "results": 0,
        "hours_since_start": 48,
    }


class TestAutonomy(unittest.TestCase):
    def setUp(self) -> None:
        self.previous = os.environ.get("PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED")
        os.environ["PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED"] = "1"
        self.store = AutonomyStore()

    def tearDown(self) -> None:
        if self.previous is None:
            os.environ.pop("PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED", None)
        else:
            os.environ["PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED"] = self.previous

    def test_raise_needs_two_people_and_l2_stays_closed(self) -> None:
        closed = request_level(
            self.store,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act_1",
            level="L2",
            actor_id="admin-1",
            role="admin",
            kpi_set=True,
            data_fresh=True,
            onboarding_audit_done=True,
        )
        self.assertFalse(closed["ok"])
        self.assertEqual(
            effective_level(self.store, tenant_id=TENANT_A, client_id=CLIENT_A, ad_account_id="act_1"),
            "L0",
        )
        pending = request_level(
            self.store,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act_1",
            level="L1",
            actor_id="admin-1",
            role="admin",
            kpi_set=True,
            data_fresh=True,
            onboarding_audit_done=True,
        )
        self.assertFalse(pending["applied"])
        self.assertEqual(
            effective_level(self.store, tenant_id=TENANT_A, client_id=CLIENT_A, ad_account_id="act_1"),
            "L0",
        )
        same = confirm_level(self.store, pending["pending_id"], actor_id="admin-1", role="approver")
        self.assertFalse(same["ok"])
        done = confirm_level(self.store, pending["pending_id"], actor_id="approver-2", role="approver")
        self.assertTrue(done["applied"])
        self.assertEqual(done["level"], "L1")
        lowered = request_level(
            self.store,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act_1",
            level="L0",
            actor_id="buyer-1",
            role="media_buyer",
        )
        self.assertTrue(lowered["applied"])
        self.assertEqual(lowered["level"], "L0")
        self.assertNotIn("@", str(self.store.history))

    def test_flag_off_is_l0_and_twelve_percent_is_rejected(self) -> None:
        os.environ["PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED"] = "0"
        blocked = request_level(
            self.store,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act_1",
            level="L1",
            actor_id="admin-1",
            role="admin",
            kpi_set=True,
            data_fresh=True,
            onboarding_audit_done=True,
        )
        self.assertFalse(blocked["ok"])
        self.assertEqual(
            effective_level(self.store, tenant_id=TENANT_A, client_id=CLIENT_A, ad_account_id="act_1"),
            "L0",
        )
        os.environ["PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED"] = "1"
        self.assertFalse(set_auto_cap(self.store, tenant_id=TENANT_A, pct=12)["ok"])
        self.assertTrue(set_auto_cap(self.store, tenant_id=TENANT_A, pct=8)["ok"])
        self.assertFalse(configure_playbook(
            self.store,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            playbook_code="PB-02",
            enabled=True,
            max_level="L2",
        )["ok"])
        self.assertTrue(configure_playbook(
            self.store,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            playbook_code="PB-02",
            enabled=True,
            max_level="L1",
        )["ok"])
        self.assertEqual(self.store.write_requests, [])

    def test_pin_blocks_only_its_tenant_and_client(self) -> None:
        self.assertTrue(add_pin(
            self.store,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            object_id="adset-1",
            actor_id="buyer-1",
        )["ok"])
        self.assertEqual(pinned_object_ids(TENANT_A, CLIENT_A, store=self.store), {"adset-1"})
        self.assertEqual(pinned_object_ids(TENANT_B, CLIENT_A, store=self.store), set())
        self.assertEqual(pinned_object_ids(TENANT_A, CLIENT_B, store=self.store), set())
        rows = [_adset("adset-1"), _adset("adset-2")]
        blocked = propose_pauses(rows, tenant_id=TENANT_A, client_id=CLIENT_A, pin_store=self.store)
        self.assertEqual([row["object_id"] for row in blocked], ["adset-2"])
        other = propose_pauses(rows, tenant_id=TENANT_B, client_id=CLIENT_A, pin_store=self.store)
        self.assertEqual({row["object_id"] for row in other}, {"adset-1", "adset-2"})
        expired = add_pin(
            self.store,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            object_id="adset-9",
            actor_id="buyer-1",
            until=datetime(2026, 12, 1, tzinfo=timezone.utc),
        )
        self.assertTrue(expired["ok"])
        self.assertNotIn(
            "adset-9",
            pinned_object_ids(
                TENANT_A,
                CLIENT_A,
                store=self.store,
                now=datetime(2026, 12, 15, tzinfo=timezone.utc),
            ),
        )

    def test_migration_sql_forces_rls_and_round_trips(self) -> None:
        up = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-autonomy.sql").read_text(encoding="utf-8")
        down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-autonomy.down.sql").read_text(encoding="utf-8")
        self.assertIn("CHECK (level IN ('L0', 'L1'))", up)
        self.assertIn("CHECK (max_level IN ('L0', 'L1'))", up)
        self.assertEqual(up.count("FORCE ROW LEVEL SECURITY"), 3)
        self.assertNotIn("campaign_write_requests", up)
        self.assertIn("DROP TABLE IF EXISTS meta_object_pins", down)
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
                cur.execute(
                    "SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE relname = 'meta_object_pins'"
                )
                self.assertEqual(cur.fetchone()[0], True)
                cur.execute(down)
                cur.execute("SELECT to_regclass('public.meta_object_pins')")
                self.assertIsNone(cur.fetchone()[0])
                cur.execute(up)
                cur.execute(down)
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
