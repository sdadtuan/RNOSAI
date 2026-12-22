"""E1 without a database: the GĐC1 migration pair follows the batch rules (one transaction, no CONCURRENTLY, strict
policy on all 14 tables, no app.meta_tenant_rls branch, no GRANT, trigger on public.clients raising on a NULL tenant,
reused tables never created, altered or dropped). The database behaviour is in test_meta_agent_content_e1_db.py."""
from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-gd1-schema.sql"
DOWN = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-gd1-schema.down.sql"
TABLES = (
    "content_pillars", "content_calendar", "content_items", "content_variants", "content_assets", "asset_provenance",
    "content_compliance_checks", "content_approvals", "content_generation_costs", "content_auto_approvals",
    "content_trust_scores", "client_delegations", "business_calendars", "business_holidays",
)
REUSED = ("brand_kits", "kb_sources", "kb_claims", "meta_client_context")
ADS = ("meta_", "clients", "creative_submissions", "daily_performance", "campaign_write_requests", "tenants")


def _code(path: Path) -> str:
    """The SQL without -- comments."""
    return "\n".join(line.split("--", 1)[0] for line in path.read_text(encoding="utf-8").splitlines())


class TestMigrationText(unittest.TestCase):
    def test_one_transaction_no_concurrently_no_grant(self) -> None:
        for path in (UP, DOWN):
            code = _code(path).upper()
            with self.subTest(file=path.name):
                self.assertNotRegex(code, r"\bBEGIN\s*;|\bCOMMIT\b|\bROLLBACK\b")
                self.assertNotIn("CONCURRENTLY", code)
                self.assertNotRegex(code, r"\bGRANT\b|\bREVOKE\b|BYPASSRLS|SECURITY DEFINER")

    def test_up_creates_the_14_tables_with_tenant_fk(self) -> None:
        code = _code(UP)
        created = re.findall(r"CREATE TABLE IF NOT EXISTS (\w+) \(", code)
        self.assertEqual(sorted(t for t in created if t != "schema_migrations"), sorted(TABLES))
        for table in TABLES:
            body = re.search(rf"CREATE TABLE IF NOT EXISTS {table} \((.*?)\n\);", code, re.S)
            self.assertIsNotNone(body, table)
            self.assertRegex(body.group(1), r"tenant_id\s+UUID NOT NULL REFERENCES tenants \(id\)", table)
            self.assertRegex(code, rf"CREATE (UNIQUE )?INDEX IF NOT EXISTS \w+\s+ON {table} \(tenant_id\b", table)
        items = re.search(r"CREATE TABLE IF NOT EXISTS content_items \((.*?)\n\);", code, re.S).group(1)
        self.assertRegex(items, r"is_template\s+BOOLEAN NOT NULL DEFAULT false")
        approvals = re.search(r"CREATE TABLE IF NOT EXISTS content_approvals \((.*?)\n\);", code, re.S).group(1)
        for column in ("state", "stage", "delegation_id", "submitted_at", "stage_due_at", "total_due_at",
                       "reminders_sent", "escalated_to"):
            self.assertRegex(approvals, rf"\n\s+{column}\s", column)

    def test_strict_policy_only(self) -> None:
        code = _code(UP)
        self.assertNotIn("meta_tenant_rls", code)
        self.assertEqual(code.count("tenant_id::text = NULLIF(current_setting(''app.tenant_id'', true), '''')"), 2)
        self.assertIn("ENABLE ROW LEVEL SECURITY", code)
        self.assertIn("FORCE ROW LEVEL SECURITY", code)
        loop = re.search(r"-- 6\. Strict tenant RLS.*?FOREACH tbl IN ARRAY ARRAY\[(.*?)\]", UP.read_text("utf-8"), re.S)
        self.assertEqual(sorted(re.findall(r"'(\w+)'", loop.group(1))), sorted(TABLES))

    def test_trigger_reads_public_clients_and_raises_when_the_tenant_is_null(self) -> None:
        code = _code(UP)
        fn = re.search(r"CREATE OR REPLACE FUNCTION ptt_content_tenant_from_client\(\).*?END \$\$;", code, re.S).group(0)
        self.assertIn("FROM public.clients c WHERE c.id = NEW.client_id", fn)
        self.assertLess(fn.index("IF client_tenant IS NULL THEN\n    RAISE EXCEPTION"),
                        fn.index("NEW.tenant_id := client_tenant"))

    def test_reused_and_ads_tables_are_not_touched(self) -> None:
        for path in (UP, DOWN):
            code = _code(path)
            with self.subTest(file=path.name):
                for table in REUSED:
                    self.assertNotRegex(code, rf"(CREATE|ALTER|DROP)\s+TABLE[^;]*\b{table}\b")
                    self.assertNotRegex(code, rf"POLICY[^;]*\bON\s+{table}\b")
                for statement in re.findall(r"(?:ALTER|DROP)\s+TABLE[^;]*", code):
                    self.assertFalse([p for p in ADS if re.search(rf"\b{p}", statement)], statement)

    def test_down_drops_the_14_tables_and_only_the_e1_editor_template(self) -> None:
        code = _code(DOWN)
        self.assertEqual(sorted(re.findall(r"DROP TABLE IF EXISTS (\w+);", code)), sorted(TABLES))
        self.assertNotIn("CASCADE", code.upper())
        self.assertIn("DROP FUNCTION IF EXISTS ptt_content_tenant_from_client();", code)
        self.assertIn("WHERE role_code = 'editor' AND caps = '[\"content:approve_ca1\", \"content:approve_ca2_editor\"]'"
                      "::jsonb", code)
        self.assertEqual(len(re.findall(r"DELETE FROM tenant_role_templates", code)), 1)

    def test_editor_template_has_exactly_two_caps(self) -> None:
        code = _code(UP)
        self.assertIn("VALUES ('editor', 'Editor', '[\"content:approve_ca1\", \"content:approve_ca2_editor\"]'::jsonb)",
                      code)
        self.assertNotIn("tenant_role_assignments (", code)


if __name__ == "__main__":
    unittest.main()
