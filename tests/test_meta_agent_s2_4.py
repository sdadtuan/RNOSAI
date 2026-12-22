"""S2-4 without a database: the migration pair, meta_entities parents written by entity_sync / pg_rows, and the AC-27
experiment lock reading those parents before daily_performance (memory store). No network, no model, no Meta."""
from __future__ import annotations

import re
import unittest
from pathlib import Path
from typing import Any

from ptt_meta import experiments as ex
from ptt_meta.entity_sync import LEARNING_FLAG, sync_entities
from ptt_meta.pg_rows import save_entity
from tests.meta_agent_env import restored_env
from tests.meta_agent_gd3_d7_support import OTHER, TENANT
from tests.test_meta_agent_gd3_hotfix_ac27 import AncestryBase, perf

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-s2-4-schema-rls.sql"
DOWN = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-s2-4-schema-rls.down.sql"
STRICT = "tenant_id = NULLIF(current_setting(''app.tenant_id'', true), '''')::uuid"


def _code(path: Path) -> str:
    return "\n".join(line.split("--", 1)[0] for line in path.read_text(encoding="utf-8").splitlines())


def entity(external_id: str, adset: str | None, campaign: str | None, *, kind: str = "ad",
           tenant: str = TENANT) -> dict[str, Any]:
    return {"tenant_id": tenant, "external_id": external_id, "entity_type": kind, "parent_adset_id": adset,
            "parent_campaign_id": campaign}


class TestMigrationFiles(unittest.TestCase):
    def test_pair_exists_with_one_version(self) -> None:
        up, down = UP.read_text(encoding="utf-8"), DOWN.read_text(encoding="utf-8")
        self.assertIn("VALUES ('s2-4-schema-rls'", up)
        self.assertIn("ON CONFLICT (version) DO NOTHING", up)
        self.assertIn("DELETE FROM schema_migrations WHERE version = 's2-4-schema-rls'", down)

    def test_no_concurrently_no_transaction_control_no_grant(self) -> None:
        for path in (UP, DOWN):
            code = _code(path)
            self.assertNotRegex(code, r"(?i)\bCONCURRENTLY\b", path.name)
            self.assertNotRegex(code, r"(?im)^\s*(BEGIN|COMMIT|ROLLBACK)\s*;", path.name)
            self.assertNotRegex(code, r"(?i)\bGRANT\b", path.name)
            self.assertNotRegex(code, r"(?i)\bBYPASSRLS\b", path.name)

    def test_up_covers_every_table_of_the_batch(self) -> None:
        code = _code(UP)
        for needle in ("ADD COLUMN IF NOT EXISTS parent_adset_id", "ADD COLUMN IF NOT EXISTS parent_campaign_id",
                       "idx_meta_entities_tenant_external ON meta_entities (tenant_id, external_id)",
                       "ARRAY['creative_submissions', 'meta_ad_creative_links']",
                       "ENABLE ROW LEVEL SECURITY", "FORCE ROW LEVEL SECURITY",
                       "REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON meta_policies FROM rnosai_meta_app",
                       "AS RESTRICTIVE FOR ALL TO rnosai_meta_app",
                       "ARRAY['meta_ad_account_settings', 'meta_entities']"):
            self.assertIn(needle, code)
        self.assertEqual(code.count(STRICT), 4, "creative policy USING + CHECK and role policy USING + CHECK")
        rec = code[code.index("CREATE POLICY ptt_meta_tenant_meta_recommendations"):]
        self.assertNotIn("app.meta_tenant_rls", rec[:rec.index("-- 4.") if "-- 4." in rec else len(rec)])
        self.assertIn("tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid", rec)
        self.assertIn("client_id::text = current_setting('app.client_id', true)", rec)

    def test_down_restores_the_c1_policy_and_removes_the_rest(self) -> None:
        code = _code(DOWN)
        self.assertIn("current_setting('app.meta_tenant_rls', true) IS DISTINCT FROM 'on'", code)
        for needle in ("DROP COLUMN IF EXISTS parent_campaign_id", "DROP COLUMN IF EXISTS parent_adset_id",
                       "DROP INDEX IF EXISTS idx_meta_entities_tenant_external", "DISABLE ROW LEVEL SECURITY",
                       "NO FORCE ROW LEVEL SECURITY", "DROP COLUMN IF EXISTS tenant_id",
                       "DROP FUNCTION IF EXISTS ptt_meta_tenant_from_client()",
                       "DROP POLICY IF EXISTS ptt_meta_app_tenant_meta_ad_account_settings",
                       "DROP POLICY IF EXISTS ptt_meta_app_tenant_meta_entities"):
            self.assertIn(needle, code)


class _Cursor:
    def __init__(self, log: list[tuple[str, tuple[Any, ...]]]) -> None:
        self.log = log

    def __enter__(self) -> "_Cursor":
        return self

    def __exit__(self, *exc: Any) -> None:
        return None

    def execute(self, sql: str, params: tuple[Any, ...] = ()) -> None:
        self.log.append((sql, params))


class _Conn:
    def __init__(self) -> None:
        self.log: list[tuple[str, tuple[Any, ...]]] = []

    def cursor(self) -> _Cursor:
        return _Cursor(self.log)


class TestEntityParentsWritten(unittest.TestCase):
    def test_adset_and_ad_parents_from_the_read_or_the_item(self) -> None:
        reads = {"as1": {"effective_status": "ACTIVE", "campaign_id": "cmp1",
                         "learning_stage_info": {"status": "LEARNING", "conversions": 3}},
                 "ad1": {"effective_status": "ACTIVE", "adset_id": "as1", "campaign_id": "cmp1"},
                 "ad2": {"effective_status": "ACTIVE"}}
        items = [{"id": "as1"}, {"id": "ad1", "entity_type": "ad"},
                 {"id": "ad2", "entity_type": "ad", "adset_id": "as2", "campaign_id": "cmp2"}]
        with restored_env(**{LEARNING_FLAG: "1"}):
            out = sync_entities({"tenant_id": TENANT, "external_account_id": "act"}, items,
                                reader=lambda query: reads[query["id"]])
        got = {(e["external_id"], e["entity_type"], e["parent_adset_id"], e["parent_campaign_id"])
               for e in out["entities"]}
        self.assertEqual(got, {("as1", "adset", None, "cmp1"), ("ad1", "ad", "as1", "cmp1"),
                               ("ad2", "ad", "as2", "cmp2")})

    def test_save_entity_sends_the_parent_columns_only_when_set(self) -> None:
        conn = _Conn()
        save_entity(conn, {"tenant_id": TENANT, "external_id": "ad1", "entity_type": "ad", "parent_adset_id": "as1",
                           "parent_campaign_id": "cmp1"})
        save_entity(conn, {"tenant_id": TENANT, "external_id": "as1", "parent_adset_id": None,
                           "parent_campaign_id": None})
        (with_parents, args), (without, args2) = conn.log
        self.assertIn("parent_adset_id, parent_campaign_id) VALUES", with_parents)
        self.assertEqual(args[-2:], ("as1", "cmp1"))
        self.assertEqual(with_parents.count("%s"), len(args))
        self.assertNotIn("parent_", without)
        self.assertEqual(without.count("%s"), len(args2))
        self.assertEqual(args2[3], "adset")


class TestLockReadsEntityParentsFirst(AncestryBase):
    def test_new_ad_with_parents_and_no_insight_is_locked(self) -> None:
        self.store.entities.append(entity("ad-new", "as-1", "cmp-1"))
        exp_id = self.running()
        cr = self.pause_ad("new-ad", "ad-new")
        self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
        lock = self.lock(cr)
        self.assertEqual((lock["result"], lock["reason_code"], lock["experiment_ids"]),
                         ("FAIL", "E_EXPERIMENT_ACTIVE", [exp_id]))
        facts = self.facts(cr)
        self.assertEqual((facts["ancestry"], facts["ancestors"], facts["unresolved"]),
                         ("resolved", ["as-1", "cmp-1"], []))

    def test_entity_parents_win_and_daily_performance_is_not_read_for_that_id(self) -> None:
        self.store.entities.append(entity("ad-9", "as-1", "cmp-1"))
        self.store.performance.append(perf("ad-9", "as-7", "cmp-7"))
        self.running()
        cr = self.pause_ad("entity-wins", "ad-9")
        self.assertEqual(self.facts(cr)["ancestors"], ["as-1", "cmp-1"])

    def test_latest_entity_row_with_parents_wins(self) -> None:
        self.store.entities.extend([entity("ad-9", "as-7", "cmp-7"), entity("ad-9", "as-1", "cmp-1"),
                                    entity("ad-9", None, None)])
        self.running()
        cr = self.pause_ad("latest", "ad-9")
        self.assertEqual(self.facts(cr)["ancestors"], ["as-1", "cmp-1"])

    def test_empty_parents_fall_back_to_daily_performance(self) -> None:
        self.store.entities.append(entity("ad-9", None, None))
        self.store.performance.append(perf("ad-9", "as-1", "cmp-1"))
        self.running()
        cr = self.pause_ad("fallback", "ad-9")
        self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
        self.assertEqual(self.facts(cr)["ancestors"], ["as-1", "cmp-1"])

    def test_adset_entity_gives_its_campaign(self) -> None:
        self.store.entities.append(entity("as-9", None, "cmp-1", kind="adset"))
        exp_id = self.running()
        cr = self.budget("sibling-entity", oid="as-9")
        self.assertEqual(self.policy(cr), "REJECTED_BY_POLICY")
        self.assertEqual(self.lock(cr)["experiment_ids"], [exp_id])

    def test_other_tenant_entity_rows_neither_lock_nor_resolve(self) -> None:
        self.store.entities.append(entity("ad-b", "as-1", "cmp-1", tenant=OTHER))
        self.running()
        cr = self.pause_ad("other-tenant", "ad-b")
        self.assertNotEqual(self.policy(cr), "REJECTED_BY_POLICY")
        self.assertEqual(self.facts(cr)["unresolved"], ["ad-b"])

    def test_mixed_ids_resolve_each_from_its_own_source(self) -> None:
        self.store.entities.append(entity("ad-e", "as-1", "cmp-1"))
        self.store.performance.append(perf("ad-p", "as-2", "cmp-1"))
        with self.repo.unit(TENANT) as unit:
            rows = ex._ancestry_rows(unit, None, ["ad-e", "ad-p", "ad-x"])
        self.assertEqual(sorted(rows), [("ad-e", "as-1", "cmp-1"), ("ad-p", "as-2", "cmp-1")])


if __name__ == "__main__":
    unittest.main()
