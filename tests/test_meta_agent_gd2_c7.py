"""L0/L1 only. A raise needs two people. An unreadable pin is not an empty pin."""
from __future__ import annotations

import os
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from ptt_meta.audit_stub import ListAuditSink, NullAuditSink, set_audit_sink
from ptt_meta.autonomy import (
    ActorSession,
    AutonomyStore,
    add_pin,
    cancel_pending,
    confirm_cap,
    confirm_level,
    configure_playbook,
    confirm_playbook,
    effective_level,
    read_pin_state,
    remove_pin,
    request_level,
    set_auto_cap,
)
from ptt_meta.alert_dispatch import MemoryDispatchStore
from ptt_meta.rec_pause import propose_pauses

ROOT = Path(__file__).resolve().parents[1]
TENANT_A = "00000000-0000-4000-8000-00000000000a"
TENANT_B = "00000000-0000-4000-8000-00000000000b"
CLIENT_A = "00000000-0000-4000-8000-0000000000c1"
CLIENT_B = "00000000-0000-4000-8000-0000000000c2"


def _session(tenant: str, client: str, actor: str, role: str, *caps: str) -> ActorSession:
    return ActorSession(tenant, client, actor, role, caps)


def _admin(tenant=TENANT_A, client=CLIENT_A, actor="admin-1") -> ActorSession:
    return _session(tenant, client, actor, "admin", "meta_agent_autonomy:manage", "meta_agent_pin:write")


def _approver(actor="approver-2") -> ActorSession:
    return _session(TENANT_A, CLIENT_A, actor, "approver", "meta_agent_autonomy:manage", "meta_agent_pin:write")


def _buyer(actor="buyer-1") -> ActorSession:
    return _session(TENANT_A, CLIENT_A, actor, "media_buyer", "meta_agent_autonomy:lower", "meta_agent_pin:write")


def _viewer() -> ActorSession:
    return _session(TENANT_A, CLIENT_A, "viewer-1", "client_viewer", "client_portal:read")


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
        self.dispatch = os.environ.get("PTT_META_AGENT_ALERT_DISPATCH_ENABLED")
        os.environ["PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED"] = "1"
        self.store = AutonomyStore()
        self.audit = ListAuditSink()
        set_audit_sink(self.audit)

    def tearDown(self) -> None:
        set_audit_sink(NullAuditSink())
        if self.previous is None:
            os.environ.pop("PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED", None)
        else:
            os.environ["PTT_META_AGENT_AUTONOMY_CONFIG_ENABLED"] = self.previous
        if self.dispatch is None:
            os.environ.pop("PTT_META_AGENT_ALERT_DISPATCH_ENABLED", None)
        else:
            os.environ["PTT_META_AGENT_ALERT_DISPATCH_ENABLED"] = self.dispatch

    def test_raise_needs_two_people_and_l2_stays_closed(self) -> None:
        closed = request_level(
            self.store,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act_1",
            level="L2",
            session=_admin(),
            kpi_set=True,
            data_fresh=True,
            onboarding_audit_done=True,
        )
        self.assertFalse(closed["ok"])
        pending = request_level(
            self.store,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act_1",
            level="L1",
            session=_admin(),
            kpi_set=True,
            data_fresh=True,
            onboarding_audit_done=True,
        )
        self.assertFalse(pending["applied"])
        same = confirm_level(
            self.store,
            pending["pending_id"],
            session=_session(TENANT_A, CLIENT_A, "admin-1", "approver", "meta_agent_autonomy:manage"),
            kpi_set=True,
            data_fresh=True,
            onboarding_audit_done=True,
        )
        self.assertFalse(same["ok"])
        stale_data = confirm_level(
            self.store,
            pending["pending_id"],
            session=_approver(),
            kpi_set=True,
            data_fresh=False,
            onboarding_audit_done=True,
        )
        self.assertEqual(stale_data["error"], "l1_conditions_missing")
        done = confirm_level(
            self.store,
            pending["pending_id"],
            session=_approver(),
            kpi_set=True,
            data_fresh=True,
            onboarding_audit_done=True,
        )
        self.assertEqual(done["level"], "L1")
        self.assertEqual(self.store.history[-1]["old"], "L0")
        notes = MemoryDispatchStore()
        os.environ["PTT_META_AGENT_ALERT_DISPATCH_ENABLED"] = "1"
        lowered = request_level(
            self.store,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act_1",
            level="L0",
            session=_buyer(),
            notify_store=notes,
        )
        self.assertTrue(lowered["applied"])
        self.assertGreaterEqual(len(notes.rows), 1)
        self.assertTrue(any(event.action == "autonomy.level.lower" for event in self.audit.events))
        self.assertNotIn("@", " ".join(event.actor for event in self.audit.events))

    def test_pending_expires_and_the_requester_can_cancel(self) -> None:
        created = datetime(2026, 12, 1, tzinfo=timezone.utc)
        pending = request_level(
            self.store,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act_1",
            level="L1",
            session=_admin(),
            kpi_set=True,
            data_fresh=True,
            onboarding_audit_done=True,
            now=created,
        )
        expired = confirm_level(
            self.store,
            pending["pending_id"],
            session=_approver(),
            kpi_set=True,
            data_fresh=True,
            onboarding_audit_done=True,
            now=created + timedelta(hours=25),
        )
        self.assertEqual(expired["error"], "pending_expired")
        again = request_level(
            self.store,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act_1",
            level="L1",
            session=_admin(),
            kpi_set=True,
            data_fresh=True,
            onboarding_audit_done=True,
            now=created,
        )
        self.store.levels[(TENANT_A, CLIENT_A, "act_1")] = "L0"
        self.store.pending[again["pending_id"]]["base_level"] = "L1"
        self.store.levels[(TENANT_A, CLIENT_A, "act_1")] = "L0"
        stale = confirm_level(
            self.store,
            again["pending_id"],
            session=_approver(),
            kpi_set=True,
            data_fresh=True,
            onboarding_audit_done=True,
            now=created + timedelta(hours=1),
        )
        self.assertEqual(stale["error"], "pending_stale")
        fresh = request_level(
            self.store,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act_1",
            level="L1",
            session=_admin(),
            kpi_set=True,
            data_fresh=True,
            onboarding_audit_done=True,
            now=created,
        )
        self.assertTrue(cancel_pending(self.store, fresh["pending_id"], session=_admin())["ok"])
        self.assertFalse(cancel_pending(self.store, fresh["pending_id"], session=_approver())["ok"])

    def test_cap_playbook_pin_permissions_and_cross_tenant(self) -> None:
        self.assertEqual(set_auto_cap(self.store, tenant_id=TENANT_A, pct=None, session=_admin())["status"], 422)
        self.assertEqual(set_auto_cap(self.store, tenant_id=TENANT_A, pct=-1, session=_admin())["status"], 422)
        self.assertEqual(set_auto_cap(self.store, tenant_id=TENANT_A, pct="nope", session=_admin())["status"], 422)
        self.assertFalse(set_auto_cap(self.store, tenant_id=TENANT_A, pct=12, session=_admin())["ok"])
        lowered = set_auto_cap(self.store, tenant_id=TENANT_A, pct=8, session=_buyer())
        self.assertTrue(lowered["applied"])
        raised = set_auto_cap(self.store, tenant_id=TENANT_A, pct=9, session=_admin())
        self.assertFalse(raised["applied"])
        self.assertTrue(confirm_cap(self.store, raised["pending_id"], session=_approver())["applied"])
        self.assertFalse(configure_playbook(
            self.store, tenant_id=TENANT_A, client_id=CLIENT_A, playbook_code="PB-02", enabled=True, max_level="L1", session=_buyer()
        )["ok"])
        opened = configure_playbook(
            self.store, tenant_id=TENANT_A, client_id=CLIENT_A, playbook_code="PB-02", enabled=True, max_level="L1", session=_admin()
        )
        self.assertFalse(opened["applied"])
        self.assertTrue(confirm_playbook(self.store, opened["pending_id"], session=_approver())["applied"])
        self.assertTrue(configure_playbook(
            self.store, tenant_id=TENANT_A, client_id=CLIENT_A, playbook_code="PB-02", enabled=False, max_level="L0", session=_buyer()
        )["applied"])
        self.assertFalse(add_pin(
            self.store, tenant_id=TENANT_A, client_id=CLIENT_A, object_id="adset-1", session=_viewer()
        )["ok"])
        self.assertTrue(add_pin(
            self.store, tenant_id=TENANT_A, client_id=CLIENT_A, object_id="adset-1", session=_buyer()
        )["ok"])
        self.assertFalse(remove_pin(
            self.store, tenant_id=TENANT_A, client_id=CLIENT_A, object_id="adset-1", session=_buyer()
        )["ok"])
        self.assertTrue(remove_pin(
            self.store, tenant_id=TENANT_A, client_id=CLIENT_A, object_id="adset-1", session=_approver()
        )["ok"])
        self.assertEqual(request_level(
            self.store, tenant_id=TENANT_B, client_id=CLIENT_A, ad_account_id="act_1", level="L0", session=_admin()
        )["error"], "tenant_mismatch")
        self.assertEqual(self.store.write_requests, [])
        self.assertTrue(self.audit.events)

    def test_unknown_pin_blocks_auto_pause_and_level_read_falls_to_l0(self) -> None:
        self.assertEqual(read_pin_state(TENANT_A, None).state, "unknown")
        self.store.pin_error = True
        self.assertEqual(read_pin_state(TENANT_A, CLIENT_A, store=self.store).reason, "pin_state_unknown")
        rows = [_adset("adset-1"), _adset("adset-2")]
        self.assertEqual(propose_pauses(rows, tenant_id=TENANT_A, client_id=CLIENT_A, pin_store=self.store), [])
        self.store.pin_error = False
        add_pin(self.store, tenant_id=TENANT_A, client_id=CLIENT_A, object_id="adset-1", session=_buyer())
        blocked = propose_pauses(rows, tenant_id=TENANT_A, client_id=CLIENT_A, pin_store=self.store)
        self.assertEqual([row["object_id"] for row in blocked], ["adset-2"])
        other = propose_pauses(rows, tenant_id=TENANT_B, client_id=CLIENT_A, pin_store=self.store)
        self.assertEqual({row["object_id"] for row in other}, {"adset-1", "adset-2"})
        self.store.levels[(TENANT_A, CLIENT_A, "act_1")] = "L1"
        self.store.level_error = True
        self.assertEqual(
            effective_level(self.store, tenant_id=TENANT_A, client_id=CLIENT_A, ad_account_id="act_1"),
            "L0",
        )

    def test_migration_and_cross_tenant_pin_read(self) -> None:
        up = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-autonomy.sql").read_text(encoding="utf-8")
        down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-autonomy.down.sql").read_text(encoding="utf-8")
        self.assertIn("CHECK (level IN ('L0', 'L1'))", up)
        self.assertNotIn("campaign_write_requests", up)
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL")
        if not url:
            return
        try:
            import psycopg2
        except ImportError:
            return
        from ptt_meta.autonomy_repo import insert_pin, load_level, load_pins
        from ptt_meta.tenant_scope import tenant_context

        conn = psycopg2.connect(url)
        conn.autocommit = True
        try:
            with conn.cursor() as cur:
                cur.execute(down)
                cur.execute(up)
            with tenant_context(TENANT_A):
                self.assertTrue(insert_pin(conn, client_id=CLIENT_A, object_id="adset-1", actor_id="actor-1"))
                seen = load_pins(conn, client_id=CLIENT_A)
            self.assertEqual(seen.state, "known")
            self.assertEqual(set(seen.ids), {"adset-1"})
            with tenant_context(TENANT_B):
                hidden = load_pins(conn, client_id=CLIENT_A)
            self.assertEqual(hidden.state, "known")
            self.assertEqual(set(hidden.ids), set())
            self.assertEqual(load_pins(conn, client_id=None).state, "unknown")
            with tenant_context(TENANT_A):
                self.assertEqual(load_level(conn, client_id=CLIENT_A, ad_account_id="missing"), "L0")
            broken = load_level(object(), client_id=CLIENT_A, ad_account_id="act_1")
            self.assertEqual(broken, "L0")
            with conn.cursor() as cur:
                cur.execute(down)
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
