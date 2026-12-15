"""Trusted config wins over the draft. A missing probe is not a pass."""
from __future__ import annotations

import os
import unicodedata
import unittest
from datetime import datetime, timezone
from pathlib import Path

from ptt_meta.policy_params import policy_param
from ptt_meta.preflight import TrustedConfig, run_preflight

ROOT = Path(__file__).resolve().parents[1]


def _trusted(**extra) -> TrustedConfig:
    base = dict(
        loaded=True,
        dictionary=[{"term": "đảm bảo", "severity": "BLOCK"}],
        industry="bat_dong_san",
        restricted_industries=[],
        sac_categories=["HOUSING"],
        advertiser_country="VN",
        allowed_locations=["VN"],
        allowed_domains=["example.com"],
        client_loaded=True,
    )
    base.update(extra)
    return TrustedConfig(**base)


def _draft(**extra):
    base = {
        "text": "can ho view song",
        "special_ad_categories": ["NONE"],
        "target_countries": ["VN"],
        "landing_url": "https://example.com/a",
        "keywords": ["can ho"],
        "landing_probe": {
            "url": "https://example.com/a",
            "measured_at": "2026-12-15T00:00:00+00:00",
            "status": 200,
            "elapsed_seconds": 1,
            "redirect_hosts": [],
            "body_text": "can ho view song",
        },
        "dictionary": [],
        "allowed_locations": ["US", "VN"],
        "allowed_domains": ["evil.example"],
        "advertiser_country": "US",
        "sac_categories": [],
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

    def test_draft_cannot_supply_its_own_allow_list(self) -> None:
        blocked = run_preflight(_draft(text="lời đảm bảo"), trusted=_trusted())
        self.assertEqual(blocked["verdict"], "BLOCK")
        self.assertFalse(blocked["cr_allowed"])
        self.assertEqual(blocked["write_requests"], [])
        empty_dict = run_preflight(_draft(), trusted=_trusted(dictionary=[]))
        self.assertNotEqual(empty_dict["verdict"], "PASS")
        self.assertIsNone(policy_param("preflight.probe_max_age_minutes").value)
        missing_time = run_preflight(
            _draft(landing_probe={"url": "https://example.com/a", "status": 200, "elapsed_seconds": 1, "redirect_hosts": []}),
            trusted=_trusted(dictionary=[], sac_categories=[], advertiser_country="VN"),
        )
        self.assertEqual(missing_time["verdict"], "BLOCK")

    def test_domain_match_unicode_and_us_advertiser(self) -> None:
        for url in (
            "https://127.0.0.1/a",
            "https://10.1.2.3/a",
            "https://192.168.1.9/a",
            "https://169.254.169.254/latest",
            "http://example.com/a",
        ):
            self.assertEqual(run_preflight(_draft(landing_url=url), trusted=_trusted()).verdict if False else run_preflight(_draft(landing_url=url), trusted=_trusted())["verdict"], "BLOCK")
        evil = run_preflight(
            _draft(landing_url="https://evil-example.com/a", landing_probe={
                "url": "https://evil-example.com/a",
                "measured_at": "2026-12-15T00:00:00+00:00",
                "status": 200,
                "elapsed_seconds": 1,
                "redirect_hosts": [],
                "body_text": "can ho",
            }),
            trusted=_trusted(dictionary=[]),
        )
        self.assertEqual(evil["verdict"], "BLOCK")
        nested = run_preflight(
            _draft(
                landing_url="https://ads.example.com/a",
                landing_probe={
                    "url": "https://ads.example.com/a",
                    "measured_at": "2026-12-15T00:00:00+00:00",
                    "status": "nope",
                    "elapsed_seconds": "soon",
                    "redirect_hosts": [],
                    "body_text": "can ho",
                },
            ),
            trusted=_trusted(dictionary=[]),
        )
        self.assertEqual(nested["verdict"], "BLOCK")
        nfd = unicodedata.normalize("NFD", "đảm bảo")
        self.assertNotEqual(nfd, "đảm bảo")
        matched = run_preflight(_draft(text=nfd), trusted=_trusted())
        self.assertEqual(matched["checks"][0]["verdict"], "BLOCK")
        us = run_preflight(
            _draft(special_ad_categories=["NONE"], target_countries=["VN"]),
            trusted=_trusted(advertiser_country="US", dictionary=[]),
        )
        self.assertEqual(us["verdict"], "BLOCK")

    def test_flag_off_and_landing_job(self) -> None:
        os.environ["PTT_META_AGENT_PREFLIGHT_ENABLED"] = "0"
        self.assertFalse(run_preflight(_draft(), trusted=_trusted())["ran"])
        os.environ["PTT_META_AGENT_PREFLIGHT_ENABLED"] = "1"
        from ptt_jobs.handlers.meta_landing_audit import run_meta_landing_audit_job

        job = run_meta_landing_audit_job(
            {
                "tenant_id": "00000000-0000-4000-8000-00000000000a",
                "ads": [_draft(id="ad-1", landing_url="https://10.0.0.8/")],
                "trusted": _trusted(),
            }
        )
        self.assertEqual(job["findings"], [])
        self.assertEqual(job["reason"], "no_connection")
        self.assertEqual(job["write_requests"], [])
        empty = run_meta_landing_audit_job({"tenant_id": "", "ads": [_draft(id="ad-1")]})
        self.assertEqual(empty["reason"], "tenant_required")
        self.assertEqual(empty["findings"], [])
        source = (ROOT / "ptt_meta" / "preflight.py").read_text(encoding="utf-8")
        self.assertNotIn("urlopen", source)
        worker = (ROOT / "ptt_worker" / "__main__.py").read_text(encoding="utf-8")
        self.assertIn("meta_landing_audit", worker)
        self.assertNotIn("systemd", (ROOT / "ptt_jobs" / "handlers" / "meta_landing_audit.py").read_text(encoding="utf-8"))

    def test_migration_creates_an_empty_dictionary(self) -> None:
        up = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-preflight.sql").read_text(encoding="utf-8")
        down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-preflight.down.sql").read_text(encoding="utf-8")
        self.assertNotIn("INSERT INTO meta_preflight_dictionaries", up)
        self.assertIn("FORCE ROW LEVEL SECURITY", up)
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
                cur.execute(down)
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
