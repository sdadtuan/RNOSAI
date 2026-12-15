"""C18: UTM is checked, not written. Project spend split stays null."""
from __future__ import annotations

import os
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
URL = (
    "https://landing.example/path?utm_source=meta&utm_medium=paid&utm_campaign=c1"
    "&utm_content=ad-9&utm_term=adset-3&fbclid=rawclick&email=lead@example.com"
)


class TestUtmProject(unittest.TestCase):
    def setUp(self) -> None:
        self.utm = os.environ.get("PTT_META_AGENT_UTM_CAPTURE_ENABLED")
        self.project = os.environ.get("PTT_META_AGENT_PROJECT_DIM_ENABLED")

    def tearDown(self) -> None:
        _restore("PTT_META_AGENT_UTM_CAPTURE_ENABLED", self.utm)
        _restore("PTT_META_AGENT_PROJECT_DIM_ENABLED", self.project)

    def test_check_does_not_write_and_drops_click_ids(self) -> None:
        from ptt_meta.policy_params import policy_param
        from ptt_meta.utm_project import check_destination, inspect_project_schema

        source = (ROOT / "ptt_meta" / "utm_project.py").read_text(encoding="utf-8")
        self.assertNotIn("urlopen", source)
        self.assertNotIn("graph.facebook", source)
        os.environ["PTT_META_AGENT_UTM_CAPTURE_ENABLED"] = "0"
        off = check_destination(URL)
        self.assertEqual(off["reason"], "utm_disabled")
        self.assertFalse(off["writes_meta"])
        self.assertIsNone(off["suggestion"])
        os.environ["PTT_META_AGENT_UTM_CAPTURE_ENABLED"] = "1"
        checked = check_destination(URL)
        self.assertTrue(checked["ok"])
        self.assertFalse(checked["writes_meta"])
        self.assertEqual(checked["utm"]["utm_content"], "ad-9")
        self.assertEqual(checked["utm"]["utm_term"], "adset-3")
        self.assertNotIn("fbclid", checked["utm"])
        self.assertNotIn("rawclick", str(checked))
        self.assertNotIn("lead@example.com", str(checked["utm"]))
        self.assertIn("fbclid", checked["dropped"])
        self.assertIsNone(checked["click_param"])
        self.assertIsNone(policy_param("utm.click_param").value)
        self.assertIsNone(policy_param("utm.client_convention").value)
        self.assertIsNone(policy_param("project.source").value)
        self.assertIsNone(policy_param("project.spend_split").value)
        missing = check_destination("https://landing.example/path?utm_source=meta")
        self.assertFalse(missing["ok"])
        self.assertIn("utm_content", missing["missing"])
        self.assertFalse(missing["suggestion"]["writes_meta"])
        self.assertIsNone(missing["suggestion"]["values"])
        os.environ["PTT_META_AGENT_PROJECT_DIM_ENABLED"] = "0"
        self.assertEqual(inspect_project_schema()["reason"], "project_dim_disabled")
        self.assertFalse(inspect_project_schema()["meta_project_daily"])

    def test_utm_columns_are_nullable_and_project_daily_is_not_created(self) -> None:
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL")
        if not url:
            self.skipTest("no test database")
        import psycopg2

        from ptt_meta.utm_project import inspect_project_schema

        os.environ["PTT_META_AGENT_PROJECT_DIM_ENABLED"] = "1"
        conn = psycopg2.connect(url)
        conn.autocommit = True
        created = False
        had_source = False
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT to_regclass('public.crm_leads')")
                created = cur.fetchone()[0] is None
                if created:
                    cur.execute("CREATE TABLE crm_leads (sqlite_lead_id BIGINT PRIMARY KEY)")
                else:
                    cur.execute(
                        """
                        SELECT 1 FROM information_schema.columns
                        WHERE table_name = 'crm_leads' AND column_name = 'utm_source'
                        """
                    )
                    had_source = cur.fetchone() is not None
                _apply(cur, (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-utm.sql").read_text(encoding="utf-8"))
                cur.execute(
                    """
                    SELECT is_nullable FROM information_schema.columns
                    WHERE table_name = 'crm_leads' AND column_name = 'utm_content'
                    """
                )
                self.assertEqual(cur.fetchone()[0], "YES")
                _apply(cur, (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-utm.down.sql").read_text(encoding="utf-8"))
                cur.execute(
                    """
                    SELECT 1 FROM information_schema.columns
                    WHERE table_name = 'crm_leads' AND column_name = 'utm_term'
                    """
                )
                self.assertIsNone(cur.fetchone())
                if had_source:
                    _apply(cur, (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-utm.sql").read_text(encoding="utf-8"))
            report = inspect_project_schema(conn)
            self.assertFalse(report["meta_project_daily"])
            self.assertIsNone(report["spend_split"])
            self.assertFalse(report["writes_meta"])
            with conn.cursor() as cur:
                cur.execute("SELECT to_regclass('public.meta_project_daily')")
                self.assertIsNone(cur.fetchone()[0])
        finally:
            with conn.cursor() as cur:
                if created:
                    cur.execute("DROP TABLE IF EXISTS crm_leads")
                    cur.execute("DELETE FROM schema_migrations WHERE version = 'c18-utm'")
            conn.close()


def _restore(name: str, previous: str | None) -> None:
    if previous is None:
        os.environ.pop(name, None)
    else:
        os.environ[name] = previous


def _apply(cur, sql: str) -> None:
    chunk: list[str] = []
    for line in sql.splitlines():
        stripped = line.strip()
        if stripped.startswith("--") and not chunk:
            continue
        chunk.append(line)
        text = "\n".join(chunk)
        if text.count("$$") % 2 == 0 and stripped.endswith(";"):
            if text.strip():
                cur.execute(text)
            chunk = []
    tail = "\n".join(chunk).strip()
    if tail:
        cur.execute(tail)


if __name__ == "__main__":
    unittest.main()
