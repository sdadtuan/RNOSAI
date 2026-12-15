"""C11 review fixes: real playbook data, durable runs, transactional locks, 1-1 shadow match."""
from __future__ import annotations

import os
import threading
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
TENANT_A = "00000000-0000-4000-8000-0000000000a1"
TENANT_B = "00000000-0000-4000-8000-0000000000b1"
CLIENT_A = "00000000-0000-4000-8000-0000000000c1"
CLIENT_B = "00000000-0000-4000-8000-0000000000c2"
NOW = datetime(2026, 12, 15, 12, tzinfo=timezone.utc)


class FixedCatalog:
    def __init__(self, payload: dict, boom: bool = False) -> None:
        self.payload = payload
        self.boom = boom
        self.loads = 0

    def load(self, conn: object, *, ad_account_id: str, client_id: str, now: datetime) -> dict:
        del conn, ad_account_id, client_id, now
        self.loads += 1
        if self.boom:
            raise RuntimeError("lead@example.com")
        return self.payload


def _pause_adsets() -> list[dict]:
    return [
        {
            "id": "ad-1",
            "campaign_id": "c1",
            "status": "active",
            "spend": 100,
            "target_cpl": 10,
            "results": 0,
            "hours_since_start": 48,
        },
        {
            "id": "ad-2",
            "campaign_id": "c1",
            "status": "active",
            "spend": 1,
            "target_cpl": 10,
            "results": 5,
            "hours_since_start": 48,
        },
    ]


class TestDurableLoop(unittest.TestCase):
    def setUp(self) -> None:
        self.saved = {
            name: os.environ.get(name)
            for name in (
                "PTT_META_AGENT_AGENT_LOOP_ENABLED",
                "PTT_META_AGENT_SHADOW_ENABLED",
                "PTT_META_AGENT_RECOMMENDATIONS_ENABLED",
            )
        }
        os.environ["PTT_META_AGENT_AGENT_LOOP_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_SHADOW_ENABLED"] = "1"
        os.environ["PTT_META_AGENT_RECOMMENDATIONS_ENABLED"] = "1"
        self.conn = None
        self.other = None
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL")
        if not url:
            self.skipTest("no test database")
        import psycopg2

        self.conn = psycopg2.connect(url)
        self.other = psycopg2.connect(url)
        self.conn.autocommit = True
        self.other.autocommit = True
        runs = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-agent-runs.sql").read_text(encoding="utf-8")
        runs_down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-agent-runs.down.sql").read_text(encoding="utf-8")
        durable = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-agent-run-durability.sql").read_text(encoding="utf-8")
        shadow_account = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-shadow-account.sql").read_text(encoding="utf-8")
        decisions = (ROOT / "docs/specs/2026-12-15-meta-agent-human-decisions.sql").read_text(encoding="utf-8")
        with self.conn.cursor() as cur:
            _apply(cur, runs_down)
            _apply(cur, runs)
            _apply(cur, decisions)
            _apply(cur, durable)
            _apply(cur, shadow_account)

    def tearDown(self) -> None:
        for name, value in self.saved.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
        if self.conn is not None:
            runs_down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-agent-runs.down.sql").read_text(encoding="utf-8")
            durable_down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-agent-run-durability.down.sql").read_text(encoding="utf-8")
            self.conn.autocommit = True
            with self.conn.cursor() as cur:
                _apply(cur, durable_down)
                _apply(cur, runs_down)
            self.conn.close()
        if self.other is not None:
            self.other.close()

    def test_missing_age_is_stale_and_a_real_pause_becomes_the_shadow_action(self) -> None:
        from ptt_jobs.handlers.meta_agent_loop import run_meta_agent_loop_job

        tempting = FixedCatalog(
            {
                "data_age_minutes": None,
                "adsets": _pause_adsets(),
                "ads": [],
                "objects": [],
                "checks": [],
                "pins": set(),
            }
        )
        stale = run_meta_agent_loop_job(
            {
                "tenant_id": TENANT_A,
                "client_id": CLIENT_A,
                "ad_account_id": "act-fresh",
                "playbook": "PB-02",
                "object_ref": "ad-1",
                "data_fresh": True,
            },
            now=NOW,
            conn=self.conn,
            catalog=tempting,
        )
        self.assertEqual(stale["reason"], "stale_data")
        self.assertEqual(stale["shadow"]["action"], "no_action")
        self.assertNotEqual(stale["decision"], "ALLOW_AUTO")
        self.assertEqual(tempting.loads, 1)

        fresh = FixedCatalog(
            {
                "data_age_minutes": 1,
                "adsets": _pause_adsets(),
                "ads": [],
                "objects": [],
                "checks": [],
                "pins": set(),
            }
        )
        later = NOW + timedelta(hours=2)
        proposed = run_meta_agent_loop_job(
            {
                "tenant_id": TENANT_A,
                "client_id": CLIENT_A,
                "ad_account_id": "act-fresh",
                "playbook": "PB-02",
                "object_ref": "ad-1",
                "data_fresh": False,
            },
            now=later,
            conn=self.conn,
            catalog=fresh,
        )
        self.assertEqual(proposed["shadow"]["action"], "pause_adset")
        self.assertEqual(proposed["shadow"]["playbook_code"], "PB-02")
        self.assertNotEqual(proposed["decision"], "ALLOW_AUTO")
        self.assertEqual(proposed["cr_ids"], [])
        self.assertEqual(proposed["write_requests"], [])

    def test_overlap_duplicate_overdue_and_failed_are_database_rows(self) -> None:
        from ptt_meta.agent_loop import start_loop

        young = str(uuid4())
        with self.conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_agent_runs (
                    id, tenant_id, client_id, ad_account_id, playbook_code, workflow_id,
                    status, started_at, cr_ids, idempotency_key
                ) VALUES (
                    %s::uuid, %s::uuid, %s::uuid, 'act-young', 'PB-02', 'agent:act-young:PB-02:other',
                    'running', %s, '[]'::jsonb, 'agent:act-young:PB-02:other'
                )
                """,
                (young, TENANT_A, CLIENT_A, NOW - timedelta(minutes=4)),
            )
        blocked = start_loop(
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act-young",
            playbook="PB-02",
            object_ref="ad-1",
            now=NOW,
            conn=self.conn,
            catalog=FixedCatalog({"data_age_minutes": 1, "adsets": [], "pins": set()}),
        )
        self.assertEqual(blocked["reason"], "overlap")
        with self.conn.cursor() as cur:
            cur.execute("SELECT status FROM meta_agent_runs WHERE id = %s::uuid", (young,))
            self.assertEqual(cur.fetchone()[0], "running")

        old = str(uuid4())
        with self.conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_agent_runs (
                    id, tenant_id, client_id, ad_account_id, playbook_code, workflow_id,
                    status, started_at, cr_ids, idempotency_key
                ) VALUES (
                    %s::uuid, %s::uuid, %s::uuid, 'act-old', 'PB-02', 'agent:act-old:PB-02:stale',
                    'running', %s, '[]'::jsonb, 'agent:act-old:PB-02:stale'
                )
                """,
                (old, TENANT_A, CLIENT_A, NOW - timedelta(minutes=6)),
            )
        resumed = start_loop(
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act-old",
            playbook="PB-02",
            object_ref="ad-1",
            now=NOW,
            conn=self.conn,
            catalog=FixedCatalog({"data_age_minutes": 1, "adsets": [], "pins": set()}),
        )
        self.assertEqual(resumed["run"]["status"], "completed")
        with self.conn.cursor() as cur:
            cur.execute("SELECT status, error FROM meta_agent_runs WHERE id = %s::uuid", (old,))
            self.assertEqual(cur.fetchone(), ("cancelled", "overdue"))
            cur.execute(
                "SELECT status FROM meta_agent_runs WHERE id = %s::uuid",
                (resumed["run"]["id"],),
            )
            self.assertEqual(cur.fetchone()[0], "completed")

        again = start_loop(
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act-old",
            playbook="PB-02",
            object_ref="ad-1",
            now=NOW,
            conn=self.conn,
            catalog=FixedCatalog({"data_age_minutes": 1, "adsets": [], "pins": set()}),
        )
        self.assertEqual(again["reason"], "duplicate_workflow")

        failed = start_loop(
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act-boom",
            playbook="PB-02",
            object_ref="ad-1",
            now=NOW,
            conn=self.conn,
            catalog=FixedCatalog({}, boom=True),
        )
        self.assertEqual(failed["reason"], "RuntimeError")
        self.assertNotIn("lead@example.com", str(failed))
        with self.conn.cursor() as cur:
            cur.execute(
                "SELECT status, error FROM meta_agent_runs WHERE id = %s::uuid",
                (failed["run_id"],),
            )
            self.assertEqual(cur.fetchone(), ("failed", "RuntimeError"))

    def test_lock_is_transactional_and_does_not_cross_tenants(self) -> None:
        from ptt_meta.agent_loop import start_loop, try_xact_lock

        self.conn.autocommit = False
        self.other.autocommit = False
        self.assertTrue(try_xact_lock(self.conn, TENANT_A, "act-lock", "PB-02"))
        self.assertTrue(try_xact_lock(self.other, TENANT_B, "act-lock", "PB-02"))
        self.other.rollback()
        self.assertFalse(try_xact_lock(self.other, TENANT_A, "act-lock", "PB-02"))
        self.conn.rollback()
        self.assertTrue(try_xact_lock(self.other, TENANT_A, "act-lock", "PB-02"))
        self.other.rollback()
        self.conn.autocommit = True
        self.other.autocommit = True

        started = threading.Event()
        release = threading.Event()

        def hold() -> None:
            started.set()
            self.assertTrue(release.wait(3))

        first: list[dict] = []

        def runner() -> None:
            first.append(
                start_loop(
                    tenant_id=TENANT_A,
                    client_id=CLIENT_A,
                    ad_account_id="act-hold",
                    playbook="PB-02",
                    object_ref="ad-1",
                    now=NOW,
                    conn=self.conn,
                    catalog=FixedCatalog({"data_age_minutes": 1, "adsets": [], "pins": set()}),
                    hold=hold,
                )
            )

        thread = threading.Thread(target=runner)
        thread.start()
        self.assertTrue(started.wait(3))
        second = start_loop(
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act-hold",
            playbook="PB-02",
            object_ref="ad-1",
            now=NOW + timedelta(hours=3),
            conn=self.other,
            catalog=FixedCatalog({"data_age_minutes": 1, "adsets": [], "pins": set()}),
        )
        self.assertEqual(second["reason"], "advisory_lock")
        release.set()
        thread.join(3)
        self.assertEqual(first[0]["run"]["status"], "completed")
        self.other.autocommit = False
        self.assertTrue(try_xact_lock(self.other, TENANT_A, "act-hold", "PB-02"))
        self.other.rollback()
        self.other.autocommit = True

    def test_shadow_match_is_one_to_one_by_playbook_and_is_stored(self) -> None:
        from ptt_meta.agent_loop import compare_shadow, compare_shadow_db

        proposed = NOW
        near = {
            "tenant_id": TENANT_A,
            "client_id": CLIENT_A,
            "object_ref": "ad-1",
            "playbook_code": "PB-02",
            "action": "pause_adset",
            "proposed_at": proposed,
        }
        far = {
            **near,
            "proposed_at": proposed + timedelta(minutes=10),
        }
        decision = {
            "id": "decision-near",
            "tenant_id": TENANT_A,
            "client_id": CLIENT_A,
            "object_ref": "ad-1",
            "playbook_code": "PB-02",
            "field": "PB-02",
            "action": "pause_adset",
            "decided_at": proposed + timedelta(minutes=1),
        }
        paired = compare_shadow([far, near], [decision])
        self.assertTrue(near["agreement"])
        self.assertEqual(near["matched_decision_id"], "decision-near")
        self.assertFalse(far["agreement"])
        self.assertEqual(paired["agreed"], 1)
        self.assertEqual(paired["agent_only"], 1)
        other_playbook = compare_shadow(
            [dict(near)],
            [{**decision, "id": "other-kind", "playbook_code": "PB-03", "field": "PB-03", "action": "budget_increase"}],
        )
        self.assertEqual(other_playbook["agreed"], 0)
        self.assertEqual(other_playbook["agent_only"], 1)
        quiet = {
            "tenant_id": TENANT_A,
            "client_id": CLIENT_A,
            "object_ref": "ad-9",
            "playbook_code": "PB-02",
            "action": "no_action",
            "proposed_at": proposed,
        }
        idle = compare_shadow([quiet], [])
        self.assertTrue(quiet["agreement"])
        self.assertEqual(idle["no_action_matched"], 1)
        self.assertEqual(idle["agent_only"], 0)
        self.assertIsNone(idle["passed"])
        self.assertEqual(idle["label"], "chưa có ngưỡng")

        shadow_id = str(uuid4())
        decision_id = str(uuid4())
        with self.conn.cursor() as cur:
            cur.execute(
                "DELETE FROM meta_human_decisions WHERE tenant_id = %s::uuid AND object_ref = 'ad-db'",
                (TENANT_A,),
            )
            cur.execute(
                "DELETE FROM meta_shadow_actions WHERE tenant_id IN (%s::uuid, %s::uuid)",
                (TENANT_A, TENANT_B),
            )
            cur.execute(
                """
                INSERT INTO meta_shadow_actions (
                    id, tenant_id, client_id, object_ref, action, playbook_code, proposed_at, cr_ids
                ) VALUES (%s::uuid, %s::uuid, %s::uuid, 'ad-db', 'pause_adset', 'PB-02', %s, '[]'::jsonb)
                """,
                (shadow_id, TENANT_A, CLIENT_A, proposed),
            )
            cur.execute(
                """
                INSERT INTO meta_human_decisions (
                    id, tenant_id, client_id, object_ref, field, old_value, new_value, actor, detected_at, source
                ) VALUES (
                    %s::uuid, %s::uuid, %s::uuid, 'ad-db', 'PB-02', '', 'pause_adset', 'buyer-1', %s, 'manual_snapshot'
                )
                """,
                (decision_id, TENANT_A, CLIENT_A, proposed + timedelta(minutes=2)),
            )
            cur.execute(
                """
                INSERT INTO meta_shadow_actions (
                    id, tenant_id, client_id, object_ref, action, playbook_code, proposed_at, cr_ids
                ) VALUES (%s::uuid, %s::uuid, %s::uuid, 'ad-other', 'pause_adset', 'PB-02', %s, '[]'::jsonb)
                """,
                (str(uuid4()), TENANT_B, CLIENT_B, proposed),
            )
        stored = compare_shadow_db(self.conn, tenant_id=TENANT_A, client_id=CLIENT_A, now=proposed + timedelta(hours=1))
        self.assertEqual(stored["agreed"], 1)
        self.assertEqual(stored["loaded"], 1)
        with self.conn.cursor() as cur:
            cur.execute(
                "SELECT agreement, matched_decision_id FROM meta_shadow_actions WHERE id = %s::uuid",
                (shadow_id,),
            )
            agreement, matched = cur.fetchone()
            self.assertTrue(agreement)
            self.assertEqual(matched, decision_id)
            cur.execute(
                "SELECT agreement FROM meta_shadow_actions WHERE tenant_id = %s::uuid",
                (TENANT_B,),
            )
            self.assertIsNone(cur.fetchone()[0])


class TestTrustScore(unittest.TestCase):
    def setUp(self) -> None:
        self.previous = os.environ.get("PTT_META_AGENT_TRUST_SCORE_ENABLED")
        os.environ["PTT_META_AGENT_TRUST_SCORE_ENABLED"] = "1"
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL")
        if not url:
            self.skipTest("no test database")
        import psycopg2

        self.conn = psycopg2.connect(url)
        self.conn.autocommit = True
        self.now = datetime(2026, 12, 15, 12, tzinfo=timezone.utc)
        files = [
            "docs/specs/2026-12-15-meta-agent-gd2-recommendations.sql",
            "docs/specs/2026-12-15-meta-agent-gd2-agent-runs.sql",
            "docs/specs/2026-12-15-meta-agent-human-decisions.sql",
            "docs/specs/2026-12-15-meta-agent-gd2-agent-run-durability.sql",
            "docs/specs/2026-12-15-meta-agent-gd2-shadow-account.sql",
            "docs/specs/2026-12-15-meta-agent-gd2-trust.sql",
        ]
        with self.conn.cursor() as cur:
            for name in files:
                _apply(cur, (ROOT / name).read_text(encoding="utf-8"))
            cur.execute("SELECT to_regclass('public.meta_autonomy_settings')")
            self.has_levels = cur.fetchone()[0] is not None
            cur.execute("SELECT to_regclass('public.campaign_write_requests')")
            self.has_requests = cur.fetchone()[0] is not None
            self.levels_before = 0
            self.requests_before = 0
            if self.has_levels:
                cur.execute("SELECT COUNT(*) FROM meta_autonomy_settings")
                self.levels_before = cur.fetchone()[0]
            if self.has_requests:
                cur.execute("SELECT COUNT(*) FROM campaign_write_requests")
                self.requests_before = cur.fetchone()[0]

    def tearDown(self) -> None:
        if self.previous is None:
            os.environ.pop("PTT_META_AGENT_TRUST_SCORE_ENABLED", None)
        else:
            os.environ["PTT_META_AGENT_TRUST_SCORE_ENABLED"] = self.previous
        if getattr(self, "conn", None) is not None:
            down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-trust.down.sql").read_text(encoding="utf-8")
            with self.conn.cursor() as cur:
                _apply(cur, down)
            self.conn.close()

    def test_null_thresholds_do_not_raise_the_level(self) -> None:
        from ptt_meta.policy_params import policy_param
        from ptt_meta.trust_score import compute_trust_score

        self.assertIsNone(policy_param("trust_score.min_acceptance_rate").value)
        self.assertIsNone(policy_param("trust_score.min_improvement_72h_rate").value)
        self.assertIsNone(policy_param("trust_score.worsen_tolerance_pct").value)
        self._seed()
        result = compute_trust_score(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act-trust",
            action_type="PB-02",
            now=self.now,
        )
        self.assertFalse(result["raises_level"])
        self.assertFalse(result["eligible"])
        self.assertIsNone(result["score"])
        self.assertTrue(result["weak_indicator"])
        self.assertFalse(result["cb11_marked"])
        self.assertEqual(result["reason"], "chưa có ngưỡng, không đủ điều kiện nâng")
        self.assertEqual(result["cr_ids"], [])
        self.assertEqual(result["write_requests"], [])
        self.assertIsNone(result["row"]["improve_72h_rate"])
        self.assertIsNone(result["row"]["rollback_rate"])
        self.assertEqual(result["row"]["acceptance_rate"], 0.5)
        self.assertEqual(result["row"]["n_acceptance"], 2)
        self.assertEqual(result["row"]["shadow_agreement_rate"], 0.5)
        self.assertEqual(result["row"]["n_shadow"], 2)
        self.assertEqual(result["row"]["n_shadow_no_action"], 1)
        with self.conn.cursor() as cur:
            cur.execute(
                """
                SELECT score, eligible, weak_indicator
                FROM meta_trust_scores
                WHERE tenant_id = %s::uuid AND ad_account_id = 'act-trust' AND action_type = 'PB-02'
                """,
                (TENANT_A,),
            )
            score, eligible, weak = cur.fetchone()
            self.assertIsNone(score)
            self.assertFalse(eligible)
            self.assertTrue(weak)
            if self.has_levels:
                cur.execute("SELECT COUNT(*) FROM meta_autonomy_settings")
                self.assertEqual(cur.fetchone()[0], self.levels_before)
            if self.has_requests:
                cur.execute("SELECT COUNT(*) FROM campaign_write_requests")
                self.assertEqual(cur.fetchone()[0], self.requests_before)
        os.environ["PTT_META_AGENT_TRUST_SCORE_ENABLED"] = "0"
        skipped = compute_trust_score(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act-trust",
            action_type="PB-02",
            now=self.now,
        )
        self.assertEqual(skipped["reason"], "trust_score_disabled")
        self.assertFalse(skipped["raises_level"])

    def test_score_date_uses_vietnam_midnight(self) -> None:
        from datetime import date

        from ptt_meta.trust_score import compute_trust_score, local_score_date

        moment = datetime(2026, 12, 14, 17, 30, tzinfo=timezone.utc)
        self.assertEqual(moment.date(), date(2026, 12, 14))
        self.assertEqual(local_score_date(moment), date(2026, 12, 15))
        self._seed()
        result = compute_trust_score(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act-trust",
            action_type="PB-02",
            now=moment,
        )
        self.assertEqual(result["row"]["score_date"], date(2026, 12, 15))

    def test_compute_reads_agreement_and_the_job_matches_first(self) -> None:
        from ptt_jobs.handlers.meta_trust_score import run_meta_trust_score_job
        from ptt_meta.trust_score import compute_trust_score

        score_source = (ROOT / "ptt_meta" / "trust_score.py").read_text(encoding="utf-8")
        job_source = (ROOT / "ptt_jobs" / "handlers" / "meta_trust_score.py").read_text(encoding="utf-8")
        self.assertNotIn("compare_shadow_db", score_source)
        self.assertIn("compare_shadow_db", job_source)
        shadow_id = str(uuid4())
        proposed = self.now - timedelta(hours=2)
        with self.conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_shadow_actions (
                    id, tenant_id, client_id, ad_account_id, object_ref, action, playbook_code,
                    proposed_at, agreement, cr_ids
                ) VALUES (%s::uuid, %s::uuid, %s::uuid, 'act-trust', 'trust-unread', 'pause_adset', 'PB-02', %s, NULL, '[]'::jsonb)
                """,
                (shadow_id, TENANT_A, CLIENT_A, proposed),
            )
        compute_trust_score(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            ad_account_id="act-trust",
            action_type="PB-02",
            now=self.now,
        )
        with self.conn.cursor() as cur:
            cur.execute("SELECT agreement FROM meta_shadow_actions WHERE id = %s::uuid", (shadow_id,))
            self.assertIsNone(cur.fetchone()[0])
            cur.execute(
                """
                INSERT INTO meta_human_decisions (
                    id, tenant_id, client_id, object_ref, field, old_value, new_value, actor, detected_at, source
                ) VALUES (%s::uuid, %s::uuid, %s::uuid, 'trust-unread', 'PB-02', '', 'pause_adset', 'buyer-1', %s, 'manual_snapshot')
                """,
                (str(uuid4()), TENANT_A, CLIENT_A, self.now - timedelta(hours=1)),
            )
        run_meta_trust_score_job(
            {
                "tenant_id": TENANT_A,
                "client_id": CLIENT_A,
                "ad_account_id": "act-trust",
                "action_type": "PB-02",
            },
            now=self.now,
            conn=self.conn,
        )
        with self.conn.cursor() as cur:
            cur.execute("SELECT agreement FROM meta_shadow_actions WHERE id = %s::uuid", (shadow_id,))
            self.assertTrue(cur.fetchone()[0])

    def test_backfill_copies_ad_account_from_the_run(self) -> None:
        run_id = str(uuid4())
        shadow_id = str(uuid4())
        with self.conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO meta_agent_runs (
                    id, tenant_id, client_id, ad_account_id, playbook_code, workflow_id,
                    status, started_at, cr_ids, idempotency_key
                ) VALUES (
                    %s::uuid, %s::uuid, %s::uuid, 'act-backfill', 'PB-02', 'agent:act-backfill:PB-02:1',
                    'completed', %s, '[]'::jsonb, 'agent:act-backfill:PB-02:1'
                )
                """,
                (run_id, TENANT_A, CLIENT_A, self.now),
            )
            cur.execute(
                """
                INSERT INTO meta_shadow_actions (
                    id, tenant_id, client_id, run_id, object_ref, action, playbook_code, proposed_at, cr_ids
                ) VALUES (%s::uuid, %s::uuid, %s::uuid, %s::uuid, 'ad-bf', 'pause_adset', 'PB-02', %s, '[]'::jsonb)
                """,
                (shadow_id, TENANT_A, CLIENT_A, run_id, self.now),
            )
            cur.execute(
                """
                UPDATE meta_shadow_actions AS s
                SET ad_account_id = r.ad_account_id
                FROM meta_agent_runs AS r
                WHERE s.run_id = r.id AND s.tenant_id = r.tenant_id AND s.ad_account_id IS NULL
                """
            )
            cur.execute("SELECT ad_account_id FROM meta_shadow_actions WHERE id = %s::uuid", (shadow_id,))
            self.assertEqual(cur.fetchone()[0], "act-backfill")

    def _seed(self) -> None:
        rec_accept = str(uuid4())
        rec_reject = str(uuid4())
        rec_other = str(uuid4())
        with self.conn.cursor() as cur:
            cur.execute(
                "DELETE FROM meta_recommendation_feedback WHERE tenant_id IN (%s::uuid, %s::uuid)",
                (TENANT_A, TENANT_B),
            )
            cur.execute(
                "DELETE FROM meta_recommendations WHERE idempotency_key IN ('idem-accept', 'idem-reject', 'idem-other')"
            )
            for rec_id, client, tenant, account, idem in (
                (rec_accept, CLIENT_A, TENANT_A, "act-trust", "idem-accept"),
                (rec_reject, CLIENT_A, TENANT_A, "act-trust", "idem-reject"),
                (rec_other, CLIENT_B, TENANT_B, "act-trust", "idem-other"),
            ):
                cur.execute(
                    """
                    INSERT INTO meta_recommendations (
                        id, tenant_id, client_id, ad_account_id, type, object_id, action, reason,
                        evidence, expected_impact, confidence, measurement_method, risk_level,
                        playbook_code, status, expires_at, idempotency_key, data_fingerprint
                    ) VALUES (
                        %s::uuid, %s::uuid, %s::uuid, %s, 'pause_adset', 'ad-1', '{}'::jsonb, 'test',
                        '{}'::jsonb, '{}'::jsonb, 'thấp', 'threshold', 'R2',
                        'PB-02', 'chờ duyệt', %s, %s, 'fp'
                    )
                    """,
                    (rec_id, tenant, client, account, self.now + timedelta(days=1), idem),
                )
            cur.execute(
                """
                INSERT INTO meta_recommendation_feedback (
                    id, tenant_id, recommendation_id, decision, reason_code, decided_by, created_at
                ) VALUES
                    (%s::uuid, %s::uuid, %s::uuid, 'accept', NULL, 'buyer-1', %s),
                    (%s::uuid, %s::uuid, %s::uuid, 'reject', 'not_now', 'buyer-1', %s),
                    (%s::uuid, %s::uuid, %s::uuid, 'accept', NULL, 'buyer-2', %s)
                """,
                (
                    str(uuid4()),
                    TENANT_A,
                    rec_accept,
                    self.now - timedelta(days=1),
                    str(uuid4()),
                    TENANT_A,
                    rec_reject,
                    self.now - timedelta(days=1),
                    str(uuid4()),
                    TENANT_B,
                    rec_other,
                    self.now - timedelta(days=1),
                ),
            )
            cur.execute(
                "DELETE FROM meta_shadow_actions WHERE tenant_id = %s::uuid AND client_id = %s::uuid",
                (TENANT_A, CLIENT_A),
            )
            cur.execute(
                "DELETE FROM meta_human_decisions WHERE tenant_id = %s::uuid AND object_ref LIKE 'trust-%%'",
                (TENANT_A,),
            )
            proposed = self.now - timedelta(hours=2)
            for object_ref, action, agreement, account in (
                ("trust-a", "pause_adset", True, "act-trust"),
                ("trust-b", "pause_adset", False, "act-trust"),
                ("trust-c", "no_action", True, "act-trust"),
                ("trust-other", "pause_adset", True, "act-other"),
            ):
                cur.execute(
                    """
                    INSERT INTO meta_shadow_actions (
                        id, tenant_id, client_id, ad_account_id, object_ref, action, playbook_code,
                        proposed_at, agreement, cr_ids
                    ) VALUES (%s::uuid, %s::uuid, %s::uuid, %s, %s, %s, 'PB-02', %s, %s, '[]'::jsonb)
                    """,
                    (str(uuid4()), TENANT_A, CLIENT_A, account, object_ref, action, proposed, agreement),
                )


def _apply(cur, sql: str) -> None:
    for statement in _statements(sql):
        cur.execute(statement)


def _statements(sql: str) -> list[str]:
    parts: list[str] = []
    current: list[str] = []
    for line in sql.splitlines():
        stripped = line.strip()
        if stripped.startswith("--"):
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
