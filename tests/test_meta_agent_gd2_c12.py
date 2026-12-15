"""C12: backtest replays production code on history and does not look ahead."""
from __future__ import annotations

import json
import os
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
TENANT = "00000000-0000-4000-8000-0000000000a1"
CLIENT = "00000000-0000-4000-8000-0000000000c1"
EARLY = datetime(2026, 12, 1, 0, tzinfo=timezone.utc)
LATE = datetime(2026, 12, 10, 0, tzinfo=timezone.utc)
NOW = LATE + timedelta(hours=1)


class TestBacktest(unittest.TestCase):
    def setUp(self) -> None:
        self.previous = os.environ.get("PTT_META_AGENT_BACKTEST_ENABLED")
        os.environ["PTT_META_AGENT_BACKTEST_ENABLED"] = "1"
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL")
        if not url:
            self.skipTest("no test database")
        import psycopg2

        self.conn = psycopg2.connect(url)
        self.conn.autocommit = True
        files = [
            "docs/specs/2026-12-15-meta-agent-structure-audit.sql",
            "docs/specs/2026-12-15-meta-agent-human-decisions.sql",
            "docs/specs/2026-12-15-meta-agent-gd2-agent-runs.sql",
            "docs/specs/2026-12-15-meta-agent-gd2-agent-run-durability.sql",
            "docs/specs/2026-12-15-meta-agent-gd2-autonomy.sql",
            "docs/specs/2026-12-15-meta-agent-gd2-backtest.sql",
        ]
        with self.conn.cursor() as cur:
            for name in files:
                _apply(cur, (ROOT / name).read_text(encoding="utf-8"))
            cur.execute("DELETE FROM meta_entity_snapshots WHERE external_id LIKE 'bt-%'")
            cur.execute(
                "DELETE FROM meta_human_decisions WHERE tenant_id = %s::uuid AND object_ref LIKE 'bt-%%'",
                (TENANT,),
            )
            self._snapshot("bt-ad-2", EARLY, _ad("bt-ad-2", spend=1, results=5))
            self._snapshot("bt-ad-1", LATE, _ad("bt-ad-1", spend=100, results=0))
            self._snapshot("bt-unowned", LATE, {"id": "bt-unowned", "campaign_id": "camp-bt", "status": "active", "spend": 100, "target_cpl": 10, "results": 0, "hours_since_start": 48})
            self._snapshot(
                "bt-b-1",
                LATE,
                _ad("bt-b-1", spend=100, results=0) | {"client_id": "00000000-0000-4000-8000-0000000000c2"},
            )
            self._snapshot(
                "bt-b-2",
                EARLY,
                _ad("bt-b-2", spend=1, results=5) | {"client_id": "00000000-0000-4000-8000-0000000000c2"},
            )
            cur.execute("DELETE FROM meta_object_pins WHERE object_id = 'bt-ad-1'")
            cur.execute(
                """
                INSERT INTO meta_object_pins (id, tenant_id, client_id, object_id, actor_id, created_at)
                VALUES (%s::uuid, %s::uuid, %s::uuid, 'bt-ad-1', 'approver-1', %s)
                """,
                (str(uuid4()), TENANT, CLIENT, NOW + timedelta(days=1)),
            )
            cur.execute(
                """
                INSERT INTO meta_human_decisions (
                    id, tenant_id, client_id, object_ref, field, old_value, new_value, actor, detected_at, source
                ) VALUES (%s::uuid, %s::uuid, %s::uuid, 'bt-ad-1', 'pause_adset', '', 'pause_adset', 'buyer-1', %s, 'manual_snapshot')
                """,
                (str(uuid4()), TENANT, CLIENT, NOW + timedelta(hours=1)),
            )
            cur.execute("SELECT to_regclass('public.meta_autonomy_settings')")
            self.has_levels = cur.fetchone()[0] is not None
            cur.execute("SELECT to_regclass('public.campaign_write_requests')")
            self.has_requests = cur.fetchone()[0] is not None
            self.levels_before = _count(cur, "meta_autonomy_settings") if self.has_levels else 0
            self.requests_before = _count(cur, "campaign_write_requests") if self.has_requests else 0

    def tearDown(self) -> None:
        if self.previous is None:
            os.environ.pop("PTT_META_AGENT_BACKTEST_ENABLED", None)
        else:
            os.environ["PTT_META_AGENT_BACKTEST_ENABLED"] = self.previous
        if getattr(self, "conn", None) is not None:
            down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-backtest.down.sql").read_text(encoding="utf-8")
            with self.conn.cursor() as cur:
                _apply(cur, down)
                cur.execute("DELETE FROM meta_entity_snapshots WHERE external_id LIKE 'bt-%'")
                cur.execute(
                    "DELETE FROM meta_human_decisions WHERE tenant_id = %s::uuid AND object_ref LIKE 'bt-%%'",
                    (TENANT,),
                )
            self.conn.close()

    def test_same_seed_matches_and_later_rows_are_not_visible_yet(self) -> None:
        import ptt_meta.rec_pause as rec_pause
        from ptt_meta.backtest import CODE_VERSION, production_engines, run_backtest
        from ptt_meta.policy_params import policy_param

        self.assertIs(production_engines()["PB-02"], rec_pause.propose_pauses)
        self.assertIsNone(policy_param("backtest.min_agreement_rate").value)
        self.assertIsNone(policy_param("backtest.max_false_positive_rate").value)
        self.assertIsNone(policy_param("backtest.min_history_days").value)
        self.assertEqual(policy_param("backtest.allow_cap_violations").value, 0)
        first = run_backtest(
            self.conn,
            tenant_id=TENANT,
            client_id=CLIENT,
            ad_account_id="act-bt",
            playbook="PB-02",
            seed="42",
            period_start=EARLY,
            period_end=NOW,
        )
        second = run_backtest(
            self.conn,
            tenant_id=TENANT,
            client_id=CLIENT,
            ad_account_id="act-bt",
            playbook="PB-02",
            seed="42",
            period_start=EARLY,
            period_end=NOW,
        )
        self.assertEqual(first["metrics"], second["metrics"])
        self.assertEqual(first["code_version"], CODE_VERSION)
        self.assertEqual(first["metrics"]["activations"], 1)
        self.assertEqual(first["metrics"]["object_ids"], ["bt-ad-1"])
        self.assertEqual(first["metrics"]["activation_times"], [NOW.isoformat()])
        self.assertNotIn(LATE.isoformat(), first["metrics"]["activation_times"])
        self.assertNotIn("false_positive_rate", first["metrics"])
        self.assertIn("unmatched_rate", first["metrics"])
        self.assertFalse(first["metrics"]["look_ahead"])
        self.assertEqual(first["metrics"]["cap_violations"], 0)
        self.assertIsNotNone(first["metrics"]["pin_assumption"])
        self.assertGreater(first["metrics"]["steps"], 2)
        self.assertLess(first["metrics"]["steps"], 20 * 24)
        self.assertIsNone(first["passed"])
        self.assertEqual(first["reason"], "chưa có ngưỡng")
        self.assertFalse(first["l2_ready"])
        self.assertEqual(first["cr_ids"], [])
        self.assertEqual(first["write_requests"], [])
        source = (ROOT / "ptt_meta" / "backtest.py").read_text(encoding="utf-8")
        self.assertNotIn("urlopen", source)
        self.assertNotIn("campaign_write_requests", source)
        with self.conn.cursor() as cur:
            if self.has_levels:
                self.assertEqual(_count(cur, "meta_autonomy_settings"), self.levels_before)
            if self.has_requests:
                self.assertEqual(_count(cur, "campaign_write_requests"), self.requests_before)
        os.environ["PTT_META_AGENT_BACKTEST_ENABLED"] = "0"
        stopped = run_backtest(
            self.conn,
            tenant_id=TENANT,
            client_id=CLIENT,
            ad_account_id="act-bt",
            playbook="PB-02",
            seed="42",
            now=NOW,
        )
        self.assertEqual(stopped["reason"], "backtest_disabled")
        self.assertFalse(stopped["l2_ready"])
        os.environ["PTT_META_AGENT_BACKTEST_ENABLED"] = "1"
        other = run_backtest(
            self.conn,
            tenant_id=TENANT,
            client_id="00000000-0000-4000-8000-0000000000c2",
            ad_account_id="act-bt",
            playbook="PB-02",
            seed="42",
            period_start=EARLY,
            period_end=NOW,
        )
        self.assertEqual(other["metrics"]["object_ids"], ["bt-b-1"])
        self.assertNotIn("bt-ad-1", other["metrics"]["object_ids"])

    def test_replay_steps_follow_the_hour_bucket_not_each_snapshot(self) -> None:
        from ptt_meta.backtest import run_backtest
        from ptt_meta.policy_params import policy_param

        self.assertIsNone(policy_param("backtest.step_minutes").value)
        start = datetime(2026, 12, 12, 0, tzinfo=timezone.utc)
        end = start + timedelta(hours=1)
        for index in range(8):
            self._snapshot(
                f"bt-step-{index}",
                start + timedelta(minutes=index),
                _ad(f"bt-step-{index}", spend=1, results=5),
            )
        result = run_backtest(
            self.conn,
            tenant_id=TENANT,
            client_id=CLIENT,
            ad_account_id="act-bt",
            playbook="PB-02",
            seed="7",
            period_start=start,
            period_end=end,
        )
        self.assertEqual(result["metrics"]["step_source"], "agent_loop_hour_bucket")
        self.assertLess(result["metrics"]["steps"], 8)

    def _snapshot(self, external_id: str, captured_at: datetime, body: dict) -> None:
        with self.conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_entity_snapshots (
                    id, tenant_id, external_id, learning_status, body, captured_at
                ) VALUES (%s::uuid, %s::uuid, %s, 'UNKNOWN', %s::jsonb, %s)
                """,
                (str(uuid4()), TENANT, external_id, json.dumps(body), captured_at),
            )


def _ad(object_id: str, *, spend: int, results: int) -> dict:
    return {
        "id": object_id,
        "campaign_id": "camp-bt",
        "client_id": CLIENT,
        "ad_account_id": "act-bt",
        "status": "active",
        "spend": spend,
        "target_cpl": 10,
        "results": results,
        "hours_since_start": 48,
    }


def _count(cur, table: str) -> int:
    cur.execute(f"SELECT COUNT(*) FROM {table}")
    return cur.fetchone()[0]


def _apply(cur, sql: str) -> None:
    for statement in _statements(sql):
        cur.execute(statement)


def _statements(sql: str) -> list[str]:
    parts: list[str] = []
    current: list[str] = []
    for line in sql.splitlines():
        stripped = line.strip()
        if stripped.startswith("--") and not current:
            continue
        current.append(line)
        text = "\n".join(current)
        if text.count("$$") % 2 == 0 and stripped.endswith(";"):
            if text.strip():
                parts.append(text.strip())
            current = []
    tail = "\n".join(current).strip()
    if tail:
        parts.append(tail)
    return parts


if __name__ == "__main__":
    unittest.main()
