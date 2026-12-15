"""Pre-flight does not pass when a check is missing, and it does not fetch pages."""
from __future__ import annotations

import os
import unittest
from pathlib import Path

from ptt_meta.policy_params import policy_param
from ptt_meta.preflight import audit_landing_pages, run_preflight

ROOT = Path(__file__).resolve().parents[1]


def _draft(**extra):
    base = {
        "text": "can ho view song",
        "dictionary": [{"term": "dam bao", "severity": "BLOCK"}],
        "industry": "bat_dong_san",
        "restricted_industries": [],
        "special_ad_categories": ["NONE"],
        "target_countries": ["VN"],
        "advertiser_country": "VN",
        "sac_categories": [],
        "landing_url": "https://example.com/a",
        "allowed_domains": ["example.com"],
        "keywords": ["can ho"],
        "allowed_locations": ["VN"],
        "landing_probe": {
            "status": 200,
            "elapsed_seconds": 1,
            "redirect_hosts": [],
            "body_text": "can ho view song",
        },
    }
    base.update(extra)
    return base


class TestPreflight(unittest.TestCase):
    def setUp(self) -> None:
        self.previous = os.environ.get("PTT_META_AGENT_PREFLIGHT_ENABLED")
        os.environ["PTT_META_AGENT_PREFLIGHT_ENABLED"] = "1"

    def tearDown(self) -> None:
        if self.previous is None:
            os.environ.pop("PTT_META_AGENT_PREFLIGHT_ENABLED", None)
        else:
            os.environ["PTT_META_AGENT_PREFLIGHT_ENABLED"] = self.previous

    def test_complete_draft_can_pass_and_a_gap_cannot(self) -> None:
        ok = run_preflight(_draft())
        self.assertEqual(ok["verdict"], "PASS")
        self.assertTrue(ok["cr_allowed"])
        empty = run_preflight(_draft(dictionary=[]))
        self.assertNotEqual(empty["verdict"], "PASS")
        self.assertIn("chưa cấu hình", empty["checks"][0]["reason"])
        self.assertIsNone(policy_param("preflight.banned_terms").value)
        self.assertIsNone(policy_param("geo.allowed_locations").value)
        missing_probe = run_preflight(_draft(landing_probe=None))
        self.assertEqual(missing_probe["verdict"], "BLOCK")
        self.assertFalse(missing_probe["cr_allowed"])

    def test_internal_addresses_and_strange_redirects_are_blocked(self) -> None:
        for url in (
            "https://127.0.0.1/a",
            "https://10.1.2.3/a",
            "https://192.168.1.9/a",
            "https://169.254.169.254/latest",
            "http://example.com/a",
            "https://localhost/a",
        ):
            row = run_preflight(_draft(landing_url=url))
            self.assertEqual(row["verdict"], "BLOCK", url)
        redirected = run_preflight(
            _draft(landing_probe={
                "status": 200,
                "elapsed_seconds": 1,
                "redirect_hosts": ["evil.example"],
                "body_text": "can ho",
            })
        )
        self.assertEqual(redirected["verdict"], "BLOCK")
        housing = run_preflight(
            _draft(
                sac_categories=["HOUSING"],
                target_countries=["US"],
                advertiser_country="US",
                special_ad_categories=["NONE"],
            )
        )
        self.assertEqual(housing["verdict"], "BLOCK")

    def test_flag_off_does_not_run_and_audit_reuses_the_landing_rule(self) -> None:
        os.environ["PTT_META_AGENT_PREFLIGHT_ENABLED"] = "0"
        self.assertFalse(run_preflight(_draft())["ran"])
        self.assertEqual(audit_landing_pages([_draft(id="ad-1")]), [])
        os.environ["PTT_META_AGENT_PREFLIGHT_ENABLED"] = "1"
        audited = audit_landing_pages([_draft(id="ad-1", landing_url="https://10.0.0.8/")])
        self.assertEqual(audited[0]["verdict"], "BLOCK")
        source = (ROOT / "ptt_meta" / "preflight.py").read_text(encoding="utf-8")
        self.assertNotIn("urlopen", source)
        self.assertNotIn("requests", source)

    def test_migration_creates_an_empty_dictionary(self) -> None:
        up = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-preflight.sql").read_text(encoding="utf-8")
        down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-preflight.down.sql").read_text(encoding="utf-8")
        self.assertNotIn("INSERT INTO meta_preflight_dictionaries", up)
        self.assertIn("FORCE ROW LEVEL SECURITY", up)
        self.assertNotIn("campaign_write_requests", up)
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
                cur.execute("SELECT COUNT(*) FROM meta_preflight_dictionaries")
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute(
                    "SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE relname = 'meta_preflight_checks'"
                )
                self.assertEqual(cur.fetchone()[0], True)
                cur.execute(down)
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
