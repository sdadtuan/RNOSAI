"""Content Agent E2 on Postgres, through ptt_meta.content_planning with a NOSUPERUSER NOBYPASSRLS role: the E2 migration
cycle (up -> up -> down -> down -> up, same state; refuses down while approval or channel data exists), pillar / calendar
/ template CRUD with the weight and channel rules, proposals that are never approved, approval that records the
approver, campaign_ref checked read-only, and tenant A / B isolation. Flag OFF opens no connection.

Runs only when PTT_META_CONTENT_E2_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, with the project migrations through content GĐC1 (E1) applied. Every value is fake; no key, no
token, no network, no model. The module removes its rows and role at the end.
"""
from __future__ import annotations

import os
import threading
import unittest
import uuid
from datetime import date
from pathlib import Path
from typing import Any
from unittest import mock
from urllib.parse import urlparse

from ptt_meta import content_planning as cp
from tests.test_meta_agent_gd3_d3_db import _connect, _run

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-e2-planning.sql"
DOWN = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-e2-planning.down.sql"
E1_UP = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-gd1-schema.sql"
E1_DOWN = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-gd1-schema.down.sql"
E3_DOWN = ROOT / "docs" / "specs" / "2026-12-23-meta-agent-content-e3-generation.down.sql"
E2_CAPS = ["content:approve_ca1", "content:approve_ca2_editor", "content_calendar:manage"]
URL_ENV = "PTT_META_CONTENT_E2_TEST_DATABASE_URL"
APP = "content_e2_rls_app"
TENANT_A = "e2000000-0000-4000-8000-00000000000a"
TENANT_B = "e2000000-0000-4000-8000-00000000000b"
CLIENT_A = "e2000000-0000-4000-8000-0000000000ca"
CLIENT_A2 = "e2000000-0000-4000-8000-0000000000cc"
CLIENT_B = "e2000000-0000-4000-8000-0000000000cb"
TENANTS = (TENANT_A, TENANT_B)
CLIENTS = (CLIENT_A, CLIENT_A2, CLIENT_B)
TABLES = ("content_items", "content_calendar", "content_pillars")
CAMP_A = "E2-FAKE-CAMP-A"
CAMP_B = "E2-FAKE-CAMP-B"
PROPOSAL = {"date_from": "2027-03-01", "date_to": "2027-03-14", "timezone": "Asia/Ho_Chi_Minh",
            "channels": ["facebook_page"], "posts_per_week": {"facebook_page": 3}, "post_times": ["09:00"],
            "weekdays": [1, 2, 3, 4, 5]}
ON = mock.patch.dict(os.environ, {cp.PLANNING_FLAG: "1"})


def _require_safe_url() -> str:
    url = os.environ.get(URL_ENV, "").strip()
    if not url:
        raise unittest.SkipTest(f"{URL_ENV} is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433 (or no explicit port)")
    return url


def _drop_role(cur: Any) -> None:
    cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP,))
    if cur.fetchone() is not None:
        cur.execute(f"DROP OWNED BY {APP}")
        cur.execute(f"DROP ROLE {APP}")


def _cleanup_rows(cur: Any) -> None:
    cur.execute("DELETE FROM meta_agent_audit_log WHERE tenant_id = ANY(%s::uuid[])", (list(TENANTS),))
    for table in TABLES:
        cur.execute(f"DELETE FROM {table} WHERE tenant_id = ANY(%s::uuid[])", (list(TENANTS),))
    cur.execute("DELETE FROM meta_seasonality_calendar WHERE tenant_id = ANY(%s::uuid[])", (list(TENANTS),))
    cur.execute("DELETE FROM meta_entities WHERE tenant_id = ANY(%s::uuid[])", (list(TENANTS),))
    cur.execute("DELETE FROM hub_campaign_map WHERE client_id = ANY(%s::uuid[])", (list(CLIENTS),))


def setUpModule() -> None:
    ON.start()
    url = _require_safe_url()
    admin = _connect(url)
    try:
        with admin.cursor() as cur:
            cur.execute("SELECT to_regclass('public.schema_migrations') IS NOT NULL")
            e3_on = False
            if cur.fetchone()[0]:
                cur.execute("SELECT 1 FROM schema_migrations WHERE version = 'content-e3-generation'")
                e3_on = cur.fetchone() is not None
            if e3_on and cur.execute("SELECT 1 FROM information_schema.columns WHERE table_name = 'content_items' AND column_name = 'brief'") is None:
                pass
            if e3_on:
                cur.execute("SELECT 1 FROM information_schema.columns WHERE table_name = 'content_items' AND column_name = 'brief'")
                if cur.fetchone() is not None:
                    cur.execute("UPDATE content_items SET brief = NULL, hashtags = NULL, cta = NULL, claim_verdict = NULL, "
                                "claim_check = NULL, claim_checked_at = NULL")
                    cur.execute("UPDATE content_variants SET claim_verdict = NULL, claim_check = NULL, claim_checked_at = NULL")
                    cur.execute("UPDATE content_generation_costs SET role = NULL, model = NULL, input_tokens = NULL, "
                                "output_tokens = NULL, brief_hash = NULL")
        if e3_on:
            _run(admin, E3_DOWN)
        _run(admin, UP)
        with admin.cursor() as cur:
            _cleanup_rows(cur)
            for tenant, name in ((TENANT_A, "E2-FAKE-A"), (TENANT_B, "E2-FAKE-B")):
                cur.execute("INSERT INTO tenants (id, name) VALUES (%s, %s) ON CONFLICT (id) DO NOTHING",
                            (tenant, f"FAKE tenant {name}"))
            for client, tenant, code in ((CLIENT_A, TENANT_A, "E2-FAKE-A"), (CLIENT_A2, TENANT_A, "E2-FAKE-A2"),
                                         (CLIENT_B, TENANT_B, "E2-FAKE-B")):
                cur.execute("INSERT INTO clients (id, code, name, tenant_id) VALUES (%s, %s, %s, %s) "
                            "ON CONFLICT (id) DO NOTHING", (client, code, f"FAKE client {code}", tenant))
            for tenant, client, camp, hub in ((TENANT_A, CLIENT_A, CAMP_A, 900001), (TENANT_B, CLIENT_B, CAMP_B, 900002)):
                cur.execute("INSERT INTO meta_entities (id, tenant_id, external_id, entity_type) "
                            "VALUES (%s, %s, %s, 'campaign')", (str(uuid.uuid4()), tenant, camp))
                cur.execute("INSERT INTO hub_campaign_map (client_id, hub_campaign_id, channel, external_campaign_id, "
                            "external_campaign_name) VALUES (%s, %s, 'meta', %s, %s)",
                            (client, hub, camp, f"FAKE campaign {camp}"))
            cur.execute("INSERT INTO meta_seasonality_calendar (id, tenant_id, client_id, date_from, date_to, label, "
                        "expected_effect) VALUES (%s, %s, %s, %s, %s, 'FAKE mùa vụ E2', 'tăng')",
                        (str(uuid.uuid4()), TENANT_A, CLIENT_A, date(2027, 3, 8), date(2027, 3, 9)))
            _drop_role(cur)
            cur.execute(f"CREATE ROLE {APP} NOSUPERUSER NOBYPASSRLS NOLOGIN")
            for table in TABLES:
                cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {table} TO {APP}")
            cur.execute(f"GRANT SELECT ON clients, meta_entities, hub_campaign_map, meta_seasonality_calendar TO {APP}")
    finally:
        admin.close()


def tearDownModule() -> None:
    url = _require_safe_url()
    admin = _connect(url)
    try:
        _run(admin, UP)  # leave the migration applied whatever a test did
        with admin.cursor() as cur:
            _cleanup_rows(cur)
            _drop_role(cur)
            cur.execute("DELETE FROM clients WHERE id = ANY(%s::uuid[])", (list(CLIENTS),))
            cur.execute("DELETE FROM tenants WHERE id = ANY(%s::uuid[])", (list(TENANTS),))
    finally:
        admin.close()
        ON.stop()


class _Base(unittest.TestCase):
    url: str
    admin: Any

    @classmethod
    def setUpClass(cls) -> None:
        cls.url = _require_safe_url()
        cls.admin = _connect(cls.url)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.admin.close()

    def setUp(self) -> None:
        with self.admin.cursor() as cur:
            for table in TABLES:
                cur.execute(f"DELETE FROM {table} WHERE tenant_id = ANY(%s::uuid[])", (list(TENANTS),))
            cur.execute("DELETE FROM meta_agent_audit_log WHERE tenant_id = ANY(%s::uuid[])", (list(TENANTS),))
        self.planning = cp.ContentPlanning(self._app_connect)

    def _app_connect(self) -> Any:
        """A fresh session as the non-superuser role."""
        conn = _connect(self.url, autocommit=False)
        with conn.cursor() as cur:
            cur.execute(f"SET ROLE {APP}")
        conn.commit()
        return conn

    def one(self, sql: str, *args: Any) -> Any:
        with self.admin.cursor() as cur:
            cur.execute(sql, args)
            return cur.fetchone()

    def pillars(self, client: str = CLIENT_A, tenant: str = TENANT_A) -> dict[str, dict[str, Any]]:
        out = {}
        for name, objective, weight in (("A", "awareness", 50), ("B", "lead", 30), ("C", "sales", 20)):
            out[name] = self.planning.create_pillar(tenant, client, {"name": f"FAKE {name}", "objective": objective,
                                                                     "weight_pct": weight}, actor="editor-a")
        return out

    def refused(self, code: str, call: Any) -> cp.PlanningError:
        with self.assertRaises(cp.PlanningError) as caught:
            call()
        self.assertEqual(caught.exception.code, code, str(caught.exception))
        return caught.exception


def _state(cur: Any) -> tuple[Any, ...]:
    cur.execute("SELECT string_agg(table_name || '.' || column_name || ':' || data_type, ',' ORDER BY 1) "
                "FROM information_schema.columns WHERE table_schema = 'public' AND "
                "((table_name = 'content_calendar' AND column_name LIKE 'approved%%') OR "
                "(table_name = 'content_items' AND column_name = 'channel'))")
    columns = cur.fetchone()[0]
    cur.execute("SELECT string_agg(conname || ':' || pg_get_constraintdef(oid), ' | ' ORDER BY conname) "
                "FROM pg_constraint WHERE conname IN ('content_calendar_approval_pair', 'content_items_channel_check')")
    checks = cur.fetchone()[0]
    cur.execute("SELECT string_agg(role_code || '=' || caps::text, ';' ORDER BY role_code) FROM tenant_role_templates")
    caps = cur.fetchone()[0]
    cur.execute("SELECT count(*) FROM schema_migrations WHERE version = 'content-e2-planning'")
    version = cur.fetchone()[0]
    cur.execute("SELECT md5(string_agg(tablename || policyname || coalesce(qual, '') || coalesce(with_check, ''), ',' "
                "ORDER BY tablename, policyname)) FROM pg_policies WHERE tablename IN "
                "('brand_kits', 'kb_sources', 'kb_claims', 'meta_client_context', 'content_calendar', 'content_items', "
                "'content_pillars')")
    policies = cur.fetchone()[0]
    return columns, checks, caps, version, policies


class TestMigrationCycle(_Base):
    def state(self) -> tuple[Any, ...]:
        with self.admin.cursor() as cur:
            return _state(cur)

    def test_up_up_down_down_up_gives_back_the_same_state(self) -> None:
        _run(self.admin, UP)
        first = self.state()
        _run(self.admin, UP)
        self.assertEqual(self.state(), first)
        self.assertEqual(first[3], 1)
        self.assertIn('editor=["content:approve_ca1", "content:approve_ca2_editor", "content_calendar:manage"]', first[2])
        _run(self.admin, DOWN)
        down = self.state()
        self.assertEqual((down[0], down[1], down[3]), (None, None, 0))
        self.assertIn('editor=["content:approve_ca1", "content:approve_ca2_editor"]', down[2])
        self.assertEqual(down[4], first[4], "policies are not touched")
        _run(self.admin, DOWN)
        self.assertEqual(self.state(), down)
        _run(self.admin, UP)
        self.assertEqual(self.state(), first)

    def test_editor_gets_only_one_more_cap_and_nobody_is_assigned(self) -> None:
        self.assertEqual(self.one("SELECT caps FROM tenant_role_templates WHERE role_code = 'editor'")[0],
                         ["content:approve_ca1", "content:approve_ca2_editor", "content_calendar:manage"])
        self.assertEqual(self.one("SELECT count(*) FROM tenant_role_assignments WHERE role_code = 'editor'")[0], 0)
        self.assertEqual(self.one("SELECT count(*) FROM tenant_role_templates WHERE caps @> "
                                  "'[\"content_calendar:manage\"]'::jsonb")[0], 1)

    def test_down_refuses_while_a_slot_records_an_approver_or_a_template_has_a_channel(self) -> None:
        pillars = self.pillars()
        slot = self.planning.create_slot(TENANT_A, CLIENT_A, {"channel": "instagram",
                                                               "planned_at": "2027-03-02T09:00:00+07:00"}, actor="e")
        self.planning.approve_calendar(TENANT_A, CLIENT_A, [slot["id"]], approver="am-a")
        with self.assertRaises(Exception) as caught:
            _run(self.admin, DOWN)
        self.assertIn("record an approver", str(caught.exception))
        with self.admin.cursor() as cur:
            cur.execute("DELETE FROM content_calendar WHERE tenant_id = %s", (TENANT_A,))
        self.planning.create_template(TENANT_A, CLIENT_A, {"pillar_id": pillars["A"]["id"], "channel": "facebook_page",
                                                           "format": "post"}, actor="e")
        with self.assertRaises(Exception) as caught:
            _run(self.admin, DOWN)
        self.assertIn("have a channel", str(caught.exception))
        self.assertEqual(self.one("SELECT count(*) FROM schema_migrations WHERE version = 'content-e2-planning'")[0], 1)

    def test_down_by_a_non_superuser_owner_refuses_and_keeps_the_approval(self) -> None:
        """FORCE RLS hides rows from a table owner that cannot bypass RLS. The down file must fail, not drop the data."""
        owner = "content_e2_owner"
        pillars = self.pillars()
        slot = self.planning.create_slot(TENANT_A, CLIENT_A, {"channel": "instagram",
                                                               "planned_at": "2027-03-02T09:00:00+07:00",
                                                               "pillar_id": pillars["A"]["id"]}, actor="e")
        self.planning.approve_calendar(TENANT_A, CLIENT_A, [slot["id"]], approver="am-a")
        with self.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (owner,))
            if cur.fetchone() is not None:
                cur.execute(f"REASSIGN OWNED BY {owner} TO postgres")
                cur.execute(f"DROP ROLE {owner}")
            cur.execute(f"CREATE ROLE {owner} NOSUPERUSER NOBYPASSRLS NOLOGIN")
            cur.execute(f"GRANT SELECT, UPDATE, DELETE ON tenant_role_templates, schema_migrations TO {owner}")
            for table in ("content_calendar", "content_items", "content_pillars"):
                cur.execute(f"ALTER TABLE {table} OWNER TO {owner}")
        conn = _connect(self.url, autocommit=False)
        try:
            with conn.cursor() as cur:
                cur.execute(f"SET ROLE {owner}")
                cur.execute("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user")
                self.assertEqual(cur.fetchone(), (False, False))
                cur.execute("BEGIN")
                with self.assertRaises(Exception):
                    cur.execute(DOWN.read_text(encoding="utf-8"))
                cur.execute("ROLLBACK")
        finally:
            conn.close()
            with self.admin.cursor() as cur:
                for table in ("content_calendar", "content_items", "content_pillars"):
                    cur.execute(f"ALTER TABLE {table} OWNER TO postgres")
                cur.execute(f"DROP OWNED BY {owner}")
                cur.execute(f"DROP ROLE {owner}")
        self.assertEqual(self.one("SELECT approved_by FROM content_calendar WHERE id = %s", (slot["id"],))[0], "am-a")
        self.assertEqual(self.one("SELECT count(*) FROM information_schema.columns WHERE table_name = 'content_calendar' "
                                  "AND column_name IN ('approved_by', 'approved_at')")[0], 2)
        self.assertEqual(self.one("SELECT count(*) FROM schema_migrations WHERE version = 'content-e2-planning'")[0], 1)

    def test_e1_and_e2_rollback_order(self) -> None:
        _run(self.admin, E1_UP)
        self.assertEqual(self.one("SELECT caps FROM tenant_role_templates WHERE role_code = 'editor'")[0], E2_CAPS)
        with self.assertRaises(Exception) as caught:
            _run(self.admin, E1_DOWN)
        self.assertIn("content-e2-planning", str(caught.exception))
        self.assertEqual(self.one("SELECT to_regclass('public.content_calendar')")[0], "content_calendar")
        self.assertEqual(self.one("SELECT count(*) FROM schema_migrations WHERE version = 'content-e2-planning'")[0], 1)
        _run(self.admin, DOWN)
        _run(self.admin, E1_DOWN)
        _run(self.admin, E1_UP)
        _run(self.admin, UP)
        self.assertEqual(self.one("SELECT caps FROM tenant_role_templates WHERE role_code = 'editor'")[0], E2_CAPS)
        _run(self.admin, E1_UP)
        self.assertEqual(self.one("SELECT caps FROM tenant_role_templates WHERE role_code = 'editor'")[0], E2_CAPS)
        # E1 down drops the tables, so the suite role must be granted again on the new ones.
        with self.admin.cursor() as cur:
            for table in TABLES:
                cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {table} TO {APP}")
            cur.execute(f"GRANT SELECT ON clients, meta_entities, hub_campaign_map, meta_seasonality_calendar TO {APP}")

    def test_up_refuses_an_editor_with_other_caps(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("UPDATE tenant_role_templates SET caps = '[\"content:edit\"]'::jsonb WHERE role_code = 'editor'")
        try:
            with self.assertRaises(Exception) as caught:
                _run(self.admin, UP)
            self.assertIn("caps this migration did not set", str(caught.exception))
        finally:
            with self.admin.cursor() as cur:
                cur.execute("UPDATE tenant_role_templates SET caps = '[\"content:approve_ca1\", "
                            "\"content:approve_ca2_editor\", \"content_calendar:manage\"]'::jsonb "
                            "WHERE role_code = 'editor'")


class TestPillars(_Base):
    def test_crud_and_weight_sum(self) -> None:
        made = self.pillars()
        self.assertEqual(made["A"]["weight_pct"], 50.0)
        listed = self.planning.list_pillars(TENANT_A, CLIENT_A)
        self.assertEqual([p["name"] for p in listed], ["FAKE A", "FAKE B", "FAKE C"])
        self.assertEqual(sum(p["weight_pct"] for p in listed), 100.0)
        error = self.refused("pillar_weight_sum_over_100", lambda: self.planning.create_pillar(
            TENANT_A, CLIENT_A, {"name": "FAKE D", "objective": "lead", "weight_pct": 0.01}, actor="e"))
        self.assertEqual(error.detail, "100.01")
        self.refused("pillar_weight_sum_over_100", lambda: self.planning.update_pillar(
            TENANT_A, CLIENT_A, made["C"]["id"], {"weight_pct": 20.5}, actor="e"))
        updated = self.planning.update_pillar(TENANT_A, CLIENT_A, made["C"]["id"], {"weight_pct": 10, "name": "FAKE C2"},
                                              actor="e")
        self.assertEqual((updated["weight_pct"], updated["name"]), (10.0, "FAKE C2"))
        self.planning.create_pillar(TENANT_A, CLIENT_A, {"name": "FAKE D", "objective": "lead", "weight_pct": 10},
                                    actor="e")
        self.refused("pillar_name_taken", lambda: self.planning.create_pillar(
            TENANT_A, CLIENT_A, {"name": "FAKE A", "objective": "lead"}, actor="e"))
        self.refused("invalid_weight", lambda: self.planning.create_pillar(
            TENANT_A, CLIENT_A2, {"name": "FAKE", "objective": "lead", "weight_pct": 120}, actor="e"))
        stored = self.planning.create_pillar(TENANT_A, CLIENT_A2, {"name": "FAKE 8.2", "objective": "lead",
                                                                   "weight_pct": 8.2}, actor="e")
        renamed = self.planning.update_pillar(TENANT_A, CLIENT_A2, stored["id"], {"name": "FAKE 8.2 renamed"}, actor="e")
        self.assertEqual((renamed["name"], renamed["weight_pct"]), ("FAKE 8.2 renamed", 8.2))
        archived = self.planning.archive_pillar(TENANT_A, CLIENT_A2, stored["id"], actor="e")
        self.assertEqual(archived["status"], "archived")
        archived = self.planning.archive_pillar(TENANT_A, CLIENT_A, made["A"]["id"], actor="e")
        self.assertEqual(archived["status"], "archived")
        self.assertEqual(len(self.planning.list_pillars(TENANT_A, CLIENT_A)), 3)
        self.assertEqual(len(self.planning.list_pillars(TENANT_A, CLIENT_A, include_archived=True)), 4)
        self.refused("pillar_weight_sum_over_100", lambda: self.planning.update_pillar(
            TENANT_A, CLIENT_A, made["A"]["id"], {"status": "active", "weight_pct": 60}, actor="e"))

    def test_other_client_of_same_tenant_has_its_own_weights(self) -> None:
        self.pillars()
        self.planning.create_pillar(TENANT_A, CLIENT_A2, {"name": "FAKE A", "objective": "lead", "weight_pct": 100},
                                    actor="e")
        self.assertEqual(len(self.planning.list_pillars(TENANT_A, CLIENT_A2)), 1)


class TestCalendar(_Base):
    def test_manual_slot_crud_in_client_timezone(self) -> None:
        made = self.pillars()
        slot = self.planning.create_slot(TENANT_A, CLIENT_A, {
            "channel": "instagram", "planned_at": "2027-03-03T19:30:00+07:00", "pillar_id": made["B"]["id"],
            "campaign_ref": CAMP_A}, actor="editor-a")
        self.assertEqual((slot["channel"], slot["planned_at"], slot["status"], slot["objective"]),
                         ("instagram", "2027-03-03T12:30:00+00:00", "planned", "lead"))
        self.assertEqual((slot["campaign_ref"], slot["approved_by"], slot["timezone"]), (CAMP_A, None, "Asia/Ho_Chi_Minh"))
        moved = self.planning.update_slot(TENANT_A, CLIENT_A, slot["id"], {"planned_at": "2027-03-04T08:00:00+07:00",
                                                                            "channel": "facebook_page"}, actor="e")
        self.assertEqual((moved["channel"], moved["planned_at"]), ("facebook_page", "2027-03-04T01:00:00+00:00"))
        listed = self.planning.list_calendar(TENANT_A, CLIENT_A, channel="facebook_page")
        self.assertEqual([s["id"] for s in listed], [slot["id"]])
        self.planning.delete_slot(TENANT_A, CLIENT_A, slot["id"], actor="e")
        self.assertEqual(self.planning.list_calendar(TENANT_A, CLIENT_A), [])

    def test_channels_outside_facebook_page_and_instagram_are_refused(self) -> None:
        for bad in ("facebook_group", "group", "threads", "tiktok", "youtube", "fb_page"):
            self.refused("channel_not_supported", lambda: self.planning.create_slot(
                TENANT_A, CLIENT_A, {"channel": bad, "planned_at": "2027-03-03T09:00:00+07:00"}, actor="e"))
            self.refused("channel_not_supported", lambda: self.planning.list_calendar(TENANT_A, CLIENT_A, channel=bad))
            self.refused("channel_not_supported", lambda: self.planning.propose_calendar(
                TENANT_A, CLIENT_A, {**PROPOSAL, "channels": [bad], "posts_per_week": {bad: 1}}, actor="e"))
        self.assertEqual(self.one("SELECT count(*) FROM content_calendar WHERE tenant_id = %s", (TENANT_A,))[0], 0)

    def test_naive_time_and_bad_timezone_are_refused(self) -> None:
        self.refused("datetime_needs_offset", lambda: self.planning.create_slot(
            TENANT_A, CLIENT_A, {"channel": "instagram", "planned_at": "2027-03-03T09:00:00"}, actor="e"))
        self.refused("invalid_timezone", lambda: self.planning.create_slot(
            TENANT_A, CLIENT_A, {"channel": "instagram", "planned_at": "2027-03-03T09:00:00+07:00",
                                 "timezone": "Mars/Base"}, actor="e"))

    def test_campaign_ref_is_read_only_and_must_be_this_clients_campaign(self) -> None:
        self.assertEqual(self.planning.list_campaigns(TENANT_A, CLIENT_A),
                         [{"campaign_ref": CAMP_A, "name": f"FAKE campaign {CAMP_A}", "active": True}])
        self.assertEqual(self.planning.list_campaigns(TENANT_A, CLIENT_A2), [])
        for ref in (CAMP_B, "E2-FAKE-NOPE"):
            self.refused("campaign_not_found", lambda: self.planning.create_slot(
                TENANT_A, CLIENT_A, {"channel": "instagram", "planned_at": "2027-03-03T09:00:00+07:00",
                                     "campaign_ref": ref}, actor="e"))
        self.refused("campaign_not_found", lambda: self.planning.propose_calendar(
            TENANT_A, CLIENT_A2, {**PROPOSAL, "campaign_ref": CAMP_A}, actor="e"))
        self.assertEqual(self.one("SELECT count(*) FROM meta_entities WHERE external_id = %s", (CAMP_A,))[0], 1)

    def test_proposal_is_never_approved_and_approval_records_the_approver(self) -> None:
        self.pillars()
        result = self.planning.propose_calendar(TENANT_A, CLIENT_A, {**PROPOSAL, "campaign_ref": CAMP_A},
                                                actor="editor-a")
        self.assertEqual((result["count"], result["approved"], result["replaced"]), (6, 0, 0))
        self.assertTrue(all(s["status"] == "proposed" and s["approved_by"] is None and s["approved_at"] is None
                            for s in result["slots"]))
        self.assertEqual({s["pillar_name"]: sum(x["pillar_name"] == s["pillar_name"] for x in result["slots"])
                          for s in result["slots"]}, {"FAKE A": 3, "FAKE B": 2, "FAKE C": 1})
        marked = [s for s in result["slots"] if s["seasonality"]]
        self.assertTrue(marked and all(s["seasonality"] == ["FAKE mùa vụ E2"] for s in marked))
        self.assertEqual(self.one("SELECT count(*) FROM content_calendar WHERE tenant_id = %s AND "
                                  "(status <> 'proposed' OR approved_by IS NOT NULL OR approved_at IS NOT NULL)",
                                  (TENANT_A,))[0], 0)
        self.refused("calendar_range_not_empty", lambda: self.planning.propose_calendar(
            TENANT_A, CLIENT_A, PROPOSAL, actor="editor-a"))
        again = self.planning.propose_calendar(TENANT_A, CLIENT_A, {**PROPOSAL, "replace_proposed": True},
                                               actor="editor-a")
        self.assertEqual((again["count"], again["replaced"]), (6, 6))

        ids = [s["id"] for s in again["slots"][:2]]
        approved = self.planning.approve_calendar(TENANT_A, CLIENT_A, ids, approver="am-a")
        self.assertTrue(all(s["status"] == "approved" and s["approved_by"] == "am-a" and s["approved_at"]
                            for s in approved))
        self.assertEqual(self.one("SELECT count(*) FROM content_calendar WHERE tenant_id = %s AND status = 'approved' "
                                  "AND approved_by = 'am-a' AND approved_at IS NOT NULL", (TENANT_A,))[0], 2)
        from ptt_meta.audit_stub import ListAuditSink

        sink = ListAuditSink()
        again_ids = [s["id"] for s in again["slots"][2:3]]
        cp.ContentPlanning(self._app_connect, audit_sink=sink).approve_calendar(TENANT_A, CLIENT_A, again_ids,
                                                                                 approver="am-a")
        events = [e for e in sink.events if e.action == "content_calendar_slot_approved"]
        self.assertEqual([(e.actor, e.object_ref, e.tenant_id) for e in events],
                         [("am-a", f"content_calendar:{again_ids[0]}", TENANT_A)])
        self.refused("slot_approved", lambda: self.planning.update_slot(TENANT_A, CLIENT_A, ids[0],
                                                                        {"channel": "instagram"}, actor="e"))
        self.refused("slot_approved", lambda: self.planning.delete_slot(TENANT_A, CLIENT_A, ids[0], actor="e"))
        rerun = self.planning.propose_calendar(TENANT_A, CLIENT_A, {**PROPOSAL, "replace_proposed": True},
                                               actor="editor-a")
        self.assertEqual(rerun["replaced"], 3, "replace keeps the 3 approved slots")
        self.refused("calendar_range_not_empty", lambda: self.planning.propose_calendar(
            TENANT_A, CLIENT_A, {**PROPOSAL, "replace_proposed": False}, actor="e"))

    def test_replace_proposed_keeps_approved_and_manual_slots_and_does_not_duplicate_a_time(self) -> None:
        self.pillars()
        proposed = self.planning.propose_calendar(TENANT_A, CLIENT_A, PROPOSAL, actor="e")["slots"]
        approved = self.planning.approve_calendar(TENANT_A, CLIENT_A, [proposed[0]["id"]], approver="am-a")[0]
        manual = self.planning.create_slot(TENANT_A, CLIENT_A, {
            "channel": "facebook_page", "planned_at": proposed[1]["planned_at"]}, actor="e")
        self.assertEqual(manual["status"], "planned")
        rerun = self.planning.propose_calendar(TENANT_A, CLIENT_A, {**PROPOSAL, "replace_proposed": True}, actor="e")
        kept = {row["id"]: row for row in self.planning.list_calendar(TENANT_A, CLIENT_A)}
        self.assertEqual(kept[approved["id"]]["status"], "approved")
        self.assertEqual(kept[approved["id"]]["approved_by"], "am-a")
        self.assertEqual(kept[manual["id"]]["status"], "planned")
        times = [(row["channel"], row["planned_at"]) for row in kept.values()]
        self.assertEqual(len(times), len(set(times)))
        self.assertTrue(all(slot["status"] == "proposed" for slot in rerun["slots"]))

    def test_two_proposals_on_separate_connections_write_one_set_of_slots(self) -> None:
        self.pillars()
        for replace in (False, True):
            with self.admin.cursor() as cur:
                cur.execute("DELETE FROM content_calendar WHERE tenant_id = %s", (TENANT_A,))
            barrier = threading.Barrier(2)
            errors: list[BaseException] = []

            def run() -> None:
                planning = cp.ContentPlanning(self._app_connect)
                barrier.wait()
                try:
                    planning.propose_calendar(TENANT_A, CLIENT_A, {**PROPOSAL, "replace_proposed": replace}, actor="e")
                except cp.PlanningError as exc:
                    errors.append(exc)
                except BaseException as exc:  # noqa: BLE001 - the assertion below reports it
                    errors.append(exc)

            threads = [threading.Thread(target=run) for _ in range(2)]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()
            unexpected = [exc for exc in errors if not isinstance(exc, cp.PlanningError)
                          or exc.code != "calendar_range_not_empty"]
            self.assertEqual(unexpected, [], replace)
            rows = self.planning.list_calendar(TENANT_A, CLIENT_A)
            times = [(row["channel"], row["planned_at"]) for row in rows]
            self.assertEqual(len(rows), 6, replace)
            self.assertEqual(len(times), len(set(times)), replace)
            self.assertTrue(all(row["status"] == "proposed" for row in rows))

    def test_impossible_dates_are_refused_on_create_and_propose(self) -> None:
        self.pillars()
        for bad in ("2027-02-30", "2027-04-31", "2027-02-29"):
            self.refused("invalid_datetime", lambda bad=bad: self.planning.create_slot(
                TENANT_A, CLIENT_A, {"channel": "instagram", "planned_at": f"{bad}T09:00:00+07:00"}, actor="e"))
            self.refused("invalid_date", lambda bad=bad: self.planning.propose_calendar(
                TENANT_A, CLIENT_A, {**PROPOSAL, "date_from": bad, "date_to": "2027-03-14"}, actor="e"))
        slot = self.planning.create_slot(TENANT_A, CLIENT_A, {"channel": "instagram",
                                                               "planned_at": "2028-02-29T09:00:00+07:00"}, actor="e")
        self.assertEqual(slot["planned_at"], "2028-02-29T02:00:00+00:00")
        self.assertEqual(self.one("SELECT count(*) FROM content_calendar WHERE tenant_id = %s", (TENANT_A,))[0], 1)

    def test_approval_is_all_or_nothing_and_needs_an_approver(self) -> None:
        self.pillars()
        slots = self.planning.propose_calendar(TENANT_A, CLIENT_A, PROPOSAL, actor="e")["slots"]
        self.refused("slot_not_found", lambda: self.planning.approve_calendar(
            TENANT_A, CLIENT_A, [slots[0]["id"], str(uuid.uuid4())], approver="am-a"))
        self.refused("required", lambda: self.planning.approve_calendar(TENANT_A, CLIENT_A, [slots[0]["id"]],
                                                                        approver=""))
        self.assertEqual(self.one("SELECT count(*) FROM content_calendar WHERE tenant_id = %s AND status = 'proposed'",
                                  (TENANT_A,))[0], 6)

    def test_proposal_needs_an_active_pillar(self) -> None:
        self.refused("no_active_pillar", lambda: self.planning.propose_calendar(TENANT_A, CLIENT_A, PROPOSAL, actor="e"))


class TestTemplates(_Base):
    def test_template_crud_needs_a_pillar_and_a_valid_channel(self) -> None:
        made = self.pillars()
        tpl = self.planning.create_template(TENANT_A, CLIENT_A, {
            "pillar_id": made["A"]["id"], "channel": "facebook_page", "format": "carousel",
            "caption": "FAKE {hook} - {cta}"}, actor="e")
        self.assertEqual((tpl["is_template"], tpl["channel"], tpl["status"], tpl["pillar_name"]),
                         (True, "facebook_page", "draft", "FAKE A"))
        self.assertEqual(self.one("SELECT is_template, channel FROM content_items WHERE id = %s", (tpl["id"],)),
                         (True, "fb_page"))
        self.refused("required", lambda: self.planning.create_template(
            TENANT_A, CLIENT_A, {"channel": "instagram", "format": "post"}, actor="e"))
        self.refused("channel_not_supported", lambda: self.planning.create_template(
            TENANT_A, CLIENT_A, {"pillar_id": made["A"]["id"], "channel": "threads", "format": "post"}, actor="e"))
        self.refused("invalid_value", lambda: self.planning.create_template(
            TENANT_A, CLIENT_A, {"pillar_id": made["A"]["id"], "channel": "instagram", "format": "video"}, actor="e"))
        self.planning.archive_pillar(TENANT_A, CLIENT_A, made["C"]["id"], actor="e")
        self.refused("pillar_archived", lambda: self.planning.create_template(
            TENANT_A, CLIENT_A, {"pillar_id": made["C"]["id"], "channel": "instagram", "format": "post"}, actor="e"))
        updated = self.planning.update_template(TENANT_A, CLIENT_A, tpl["id"], {"channel": "instagram"}, actor="e")
        self.assertEqual(updated["channel"], "instagram")
        self.assertEqual(len(self.planning.list_templates(TENANT_A, CLIENT_A, channel="instagram")), 1)
        self.assertEqual(self.planning.list_templates(TENANT_A, CLIENT_A, channel="facebook_page"), [])
        self.assertEqual(len(self.planning.list_templates(TENANT_A, CLIENT_A, pillar_id=made["A"]["id"])), 1)
        archived = self.planning.archive_template(TENANT_A, CLIENT_A, tpl["id"], actor="e")
        self.assertEqual(archived["status"], "archived")
        self.refused("template_archived", lambda: self.planning.update_template(
            TENANT_A, CLIENT_A, tpl["id"], {"format": "post"}, actor="e"))


class TestTenantIsolation(_Base):
    def setUp(self) -> None:
        super().setUp()
        self.a = self.pillars(CLIENT_A, TENANT_A)
        self.b = self.pillars(CLIENT_B, TENANT_B)
        self.slot_b = self.planning.create_slot(TENANT_B, CLIENT_B, {"channel": "instagram",
                                                                      "planned_at": "2027-03-03T09:00:00+07:00"},
                                                actor="editor-b")
        self.tpl_b = self.planning.create_template(TENANT_B, CLIENT_B, {"pillar_id": self.b["A"]["id"],
                                                                        "channel": "instagram", "format": "post"},
                                                   actor="editor-b")

    def test_role_is_bound_by_rls(self) -> None:
        self.assertEqual(self.one("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = %s", (APP,)),
                         (False, False))

    def test_tenant_a_cannot_reach_tenant_b_rows(self) -> None:
        self.refused("client_not_found", lambda: self.planning.list_pillars(TENANT_A, CLIENT_B))
        self.refused("client_not_found", lambda: self.planning.list_calendar(TENANT_A, CLIENT_B))
        self.refused("client_not_found", lambda: self.planning.create_pillar(
            TENANT_A, CLIENT_B, {"name": "FAKE X", "objective": "lead"}, actor="e"))
        self.refused("client_not_found", lambda: self.planning.list_templates(TENANT_A, CLIENT_B))
        self.refused("pillar_not_found", lambda: self.planning.update_pillar(
            TENANT_A, CLIENT_A, self.b["A"]["id"], {"weight_pct": 1}, actor="e"))
        self.refused("pillar_not_found", lambda: self.planning.create_slot(
            TENANT_A, CLIENT_A, {"channel": "instagram", "planned_at": "2027-03-03T09:00:00+07:00",
                                 "pillar_id": self.b["A"]["id"]}, actor="e"))
        self.refused("slot_not_found", lambda: self.planning.approve_calendar(
            TENANT_A, CLIENT_A, [self.slot_b["id"]], approver="am-a"))
        self.refused("template_not_found", lambda: self.planning.update_template(
            TENANT_A, CLIENT_A, self.tpl_b["id"], {"format": "reel"}, actor="e"))
        self.refused("campaign_not_found", lambda: self.planning.create_slot(
            TENANT_A, CLIENT_A, {"channel": "instagram", "planned_at": "2027-03-03T09:00:00+07:00",
                                 "campaign_ref": CAMP_B}, actor="e"))
        self.assertEqual(self.one("SELECT status FROM content_calendar WHERE id = %s", (self.slot_b["id"],))[0],
                         "planned")
        self.assertEqual([p["name"] for p in self.planning.list_pillars(TENANT_B, CLIENT_B)],
                         ["FAKE A", "FAKE B", "FAKE C"])

    def test_without_app_tenant_id_the_role_sees_nothing(self) -> None:
        conn = self._app_connect()
        try:
            with conn.cursor() as cur:
                for table in TABLES:
                    cur.execute(f"SELECT count(*) FROM {table}")
                    self.assertEqual(cur.fetchone()[0], 0, table)
        finally:
            conn.rollback()
            conn.close()

    def test_flag_off_opens_no_connection(self) -> None:
        def no_connect() -> Any:
            raise AssertionError("connected with the flag off")

        with mock.patch.dict(os.environ, {cp.PLANNING_FLAG: "0"}):
            with self.assertRaises(cp.PlanningDisabled):
                cp.ContentPlanning(no_connect).list_pillars(TENANT_A, CLIENT_A)


if __name__ == "__main__":
    unittest.main()
