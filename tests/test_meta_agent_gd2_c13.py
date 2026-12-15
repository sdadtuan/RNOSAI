"""C13: client memory stays inside the tenant and ranking does not change policy."""
from __future__ import annotations

import os
import unittest
from pathlib import Path

from ptt_meta.audit_stub import ListAuditSink, get_audit_sink, set_audit_sink
from ptt_meta.autonomy import ActorSession
from ptt_meta.client_memory import embed_text, forget, learn_rank_features, list_memory, rank_recommendations, remember
from ptt_meta.policy_params import policy_param

ROOT = Path(__file__).resolve().parents[1]
TENANT_A = "00000000-0000-4000-8000-0000000000a1"
TENANT_B = "00000000-0000-4000-8000-0000000000b1"
CLIENT_A = "00000000-0000-4000-8000-0000000000c1"
CLIENT_B = "00000000-0000-4000-8000-0000000000c2"
AM = ActorSession(TENANT_A, CLIENT_A, "am-1", "account_manager", ("meta_agent_memory:read", "meta_agent_memory:write"))
ADMIN = ActorSession(
    TENANT_A,
    CLIENT_A,
    "admin-1",
    "admin_tenant",
    ("meta_agent_memory:read", "meta_agent_memory:write", "meta_agent_memory:forget"),
)
VIEWER = ActorSession(TENANT_A, CLIENT_A, "viewer-1", "client_viewer", ("client_portal:read",))
AM_B = ActorSession(TENANT_B, CLIENT_B, "am-2", "account_manager", ("meta_agent_memory:read", "meta_agent_memory:write"))


class TestClientMemory(unittest.TestCase):
    def setUp(self) -> None:
        self.previous = os.environ.get("PTT_META_AGENT_CLIENT_MEMORY_ENABLED")
        os.environ["PTT_META_AGENT_CLIENT_MEMORY_ENABLED"] = "1"
        self.sink = ListAuditSink()
        self.previous_sink = get_audit_sink()
        set_audit_sink(self.sink)
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL")
        if not url:
            self.skipTest("no test database")
        import psycopg2

        self.conn = psycopg2.connect(url)
        self.conn.autocommit = True
        sql = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-memory.sql").read_text(encoding="utf-8")
        version = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-memory-version.sql").read_text(encoding="utf-8")
        with self.conn.cursor() as cur:
            _apply(cur, sql)
            _apply(cur, version)

    def tearDown(self) -> None:
        set_audit_sink(self.previous_sink)
        if self.previous is None:
            os.environ.pop("PTT_META_AGENT_CLIENT_MEMORY_ENABLED", None)
        else:
            os.environ["PTT_META_AGENT_CLIENT_MEMORY_ENABLED"] = self.previous
        if getattr(self, "conn", None) is not None:
            down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-memory.down.sql").read_text(encoding="utf-8")
            with self.conn.cursor() as cur:
                _apply(cur, down)
            self.conn.close()

    def test_memory_is_scoped_versioned_and_ranking_does_not_change_policy(self) -> None:
        self.assertIsNone(policy_param("memory.retention_days").value)
        self.assertFalse(policy_param("memory.may_change_policy").value)
        self.assertEqual(embed_text("can ho")["reason"], "embedding_deferred")
        rejected = remember(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            actor_id="am-1",
            kind="goal",
            source="human",
            source_ref="goal-1",
            session=AM,
            payload={"note": "goi 0903123456"},
        )
        nested = remember(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            actor_id="am-1",
            kind="goal",
            source="human",
            source_ref="goal-nested",
            session=AM,
            payload={"x": {"phone": "0903123456"}, "items": ["lead@example.com"]},
        )
        self.assertEqual(nested["reason"], "pii_rejected")
        ref = remember(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            actor_id="am-1",
            kind="goal",
            source="human",
            source_ref="lead@example.com",
            session=AM,
            payload={"ref": "ok"},
        )
        self.assertEqual(ref["reason"], "pii_rejected")
        self.assertEqual(rejected["reason"], "pii_rejected")
        saved = remember(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            actor_id="am-1",
            kind="banned_term_ref",
            source="human",
            source_ref="dict-1",
            session=AM,
            payload={"ref": "dict-1"},
        )
        self.assertTrue(saved["ok"])
        self.assertEqual(self.sink.events[-1].action, "client_memory_remember")
        self.assertEqual(self.sink.events[-1].after, {"kind": "banned_term_ref", "source_ref": "dict-1", "version": 1})
        self.assertNotIn("payload", self.sink.events[-1].after)
        self.assertEqual(saved["version"], 1)
        self.assertIsNone(saved["retention_until"])
        again = remember(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            actor_id="am-1",
            kind="banned_term_ref",
            source="system",
            source_ref="dict-1",
            session=AM,
            payload={"ref": "dict-1"},
        )
        self.assertEqual(again["version"], 2)
        remember(
            self.conn,
            tenant_id=TENANT_B,
            client_id=CLIENT_B,
            actor_id="am-2",
            kind="goal",
            source="human",
            source_ref="goal-b",
            session=AM_B,
            payload={"ref": "goal-b"},
        )
        visible = list_memory(self.conn, tenant_id=TENANT_A, client_id=CLIENT_A, session=AM)
        self.assertEqual({row["source_ref"] for row in visible}, {"dict-1"})
        self.assertEqual(list_memory(self.conn, tenant_id=TENANT_B, client_id=CLIENT_A, session=AM_B), [])
        before = policy_param("PB-02.spend_multiple_of_target_cpl").value
        learned = learn_rank_features(self.conn, tenant_id=TENANT_A, client_id=CLIENT_A)
        self.assertFalse(learned["changed_policy"])
        self.assertEqual(policy_param("PB-02.spend_multiple_of_target_cpl").value, before)
        self.assertIsNone(policy_param("memory.rank_min_feedback").value)
        self.assertEqual(learned["window"], "cửa sổ null, lấy toàn bộ")
        ordered = rank_recommendations(
            [
                {"playbook_code": "PB-03", "created_at": "2026-12-01"},
                {"playbook_code": "PB-02", "created_at": "2026-12-02"},
            ],
            {"PB-02": {"accept": 3, "reject": 0}, "PB-03": {"accept": 0, "reject": 2}},
        )
        self.assertEqual([item["playbook_code"] for item in ordered], ["PB-03", "PB-02"])
        os.environ["PTT_META_AGENT_CLIENT_MEMORY_ENABLED"] = "0"
        timed = rank_recommendations(
            [
                {"playbook_code": "PB-03", "created_at": "2026-12-01"},
                {"playbook_code": "PB-02", "created_at": "2026-12-02"},
            ],
            {"PB-02": {"accept": 3, "reject": 0}},
        )
        self.assertEqual([item["created_at"] for item in timed], ["2026-12-01", "2026-12-02"])
        os.environ["PTT_META_AGENT_CLIENT_MEMORY_ENABLED"] = "1"
        removed = forget(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            actor_id="am-1",
            memory_id=saved["id"],
            session=VIEWER,
        )
        self.assertEqual(removed["reason"], "role_denied")
        removed = forget(
            self.conn,
            tenant_id=TENANT_A,
            client_id=CLIENT_A,
            actor_id="admin-1",
            memory_id=saved["id"],
            session=ADMIN,
        )
        self.assertTrue(removed["ok"])
        self.assertEqual(self.sink.events[-1].action, "client_memory_forget")
        self.assertNotIn(saved["id"], {row["id"] for row in list_memory(self.conn, tenant_id=TENANT_A, client_id=CLIENT_A, session=AM)})

    def test_two_writers_get_different_versions(self) -> None:
        import os
        import threading

        import psycopg2

        url = os.environ["PTT_META_TENANT_TEST_DATABASE_URL"]
        barrier = threading.Barrier(2)
        versions: list[int] = []

        def writer() -> None:
            conn = psycopg2.connect(url)
            conn.autocommit = True
            barrier.wait()
            result = remember(
                conn,
                tenant_id=TENANT_A,
                client_id=CLIENT_A,
                actor_id="am-1",
                kind="goal",
                source="human",
                source_ref="race-1",
                session=AM,
                payload={"ref": "race"},
            )
            versions.append(result["version"])
            conn.close()

        threads = [threading.Thread(target=writer), threading.Thread(target=writer)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(5)
        self.assertEqual(sorted(versions), [1, 2])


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
