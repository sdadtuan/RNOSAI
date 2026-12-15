"""C14: roles stay inside an allowlist and the verifier blocks a bad number."""
from __future__ import annotations

import os
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TENANT = "00000000-0000-4000-8000-0000000000a1"
CLIENT = "00000000-0000-4000-8000-0000000000c1"
CLEAR = {"preflight": "PASS", "pin": "clear", "sac": "PASS", "needs_approval": False, "over_cap": False}


class TestRoles(unittest.TestCase):
    def setUp(self) -> None:
        self.previous = os.environ.get("PTT_META_AGENT_AGENT_ROLES_ENABLED")

    def tearDown(self) -> None:
        if self.previous is None:
            os.environ.pop("PTT_META_AGENT_AGENT_ROLES_ENABLED", None)
        else:
            os.environ["PTT_META_AGENT_AGENT_ROLES_ENABLED"] = self.previous

    def test_executor_has_no_tools_and_llm_roles_do_not_call_a_model(self) -> None:
        from ptt_meta.agent_roles import allowlist, handoff, model_route, roles_enabled, run_role
        from ptt_meta.policy_params import policy_param

        source = (ROOT / "ptt_meta" / "agent_roles.py").read_text(encoding="utf-8")
        self.assertNotIn("urlopen", source)
        self.assertNotIn("openai", source.lower())
        self.assertNotIn("httpx", source)
        self.assertEqual(allowlist("Executor"), ())
        for role in ("Creative", "Analyst", "Reporter"):
            self.assertNotIn("meta_write", allowlist(role))
        self.assertEqual(allowlist("Compliance", untrusted=True), ("read_metrics", "read_memory"))
        executor = run_role("Executor")
        self.assertEqual(executor["reason"], "executor_gd2_no_tools")
        self.assertFalse(executor["llm"])
        self.assertFalse(executor["writes_meta"])
        os.environ.pop("PTT_META_AGENT_AGENT_ROLES_ENABLED", None)
        self.assertFalse(roles_enabled())
        self.assertTrue(run_role("Monitor")["ok"])
        self.assertTrue(run_role("Compliance")["ok"])
        self.assertTrue(run_role("Verifier")["ok"])
        self.assertTrue(run_role("Executor")["reason"] == "executor_gd2_no_tools")
        self.assertEqual(run_role("Creative", task="narrate")["reason"], "role_disabled")
        stopped = run_role("Creative", task="narrate", disabled_roles=("Creative",))
        self.assertEqual(stopped["reason"], "role_disabled")
        self.assertTrue(run_role("Monitor", disabled_roles=("Creative",))["ok"])
        os.environ["PTT_META_AGENT_AGENT_ROLES_ENABLED"] = "1"
        deferred = run_role("Reporter", task="narrate")
        self.assertEqual(deferred["reason"], "llm_deferred")
        self.assertFalse(deferred["llm"])
        self.assertIsNone(deferred["model"])
        self.assertIsNone(model_route("Analyst")["model"])
        self.assertIsNone(policy_param("agents.model_routing.light").value)
        self.assertIsNone(policy_param("agents.role_monthly_cap_usd").value)
        self.assertFalse(handoff("Analyst", "Reporter", "viết tự do")["ok"])
        self.assertTrue(handoff("Analyst", "Reporter", {"kind": "finding", "id": "f-1"})["ok"])

    def test_verifier_blocks_a_wrong_number_and_does_not_open_a_gate(self) -> None:
        from ptt_meta.agent_roles import TEMPLATE, verify_before_write

        good = verify_before_write(
            "Có 3 leads và 1000 VND. Tỷ lệ 12.5%. Ngày 2026-12-15.",
            {"leads": 3, "spend": 1000, "rate": "0.125", "dates": ["2026-12-15"]},
            CLEAR,
        )
        self.assertTrue(good["ok"])
        self.assertIsNone(good["alert"])
        bad = verify_before_write("Có 4 leads và 1000 VND.", {"leads": 3, "spend": 1000}, CLEAR)
        self.assertFalse(bad["ok"])
        self.assertEqual(bad["text"], TEMPLATE)
        self.assertNotIn("4", bad["text"])
        self.assertIn("count", bad["mismatches"])
        self.assertEqual(bad["alert"]["message"], TEMPLATE)
        self.assertFalse(bad["alert"]["sent"])
        unsourced = verify_before_write("Tăng 12.", {"leads": 3}, CLEAR)
        self.assertIn("unsourced", unsourced["mismatches"])
        rate = verify_before_write("Tỷ lệ 13%.", {"rate": "0.125"}, CLEAR)
        self.assertIn("rate", rate["mismatches"])
        dated = verify_before_write("Ngày 2026-12-16.", {"dates": ["2026-12-15"]}, CLEAR)
        self.assertIn("date", dated["mismatches"])
        gated = verify_before_write(
            "Có 3 leads.",
            {"leads": 3},
            {"preflight": "BLOCK", "pin": "unknown", "sac": "BLOCK", "needs_approval": True, "over_cap": True},
        )
        self.assertFalse(gated["ok"])
        self.assertFalse(gated["loosens_gates"])
        self.assertEqual(gated["mismatches"], ["preflight", "pin", "sac", "approval", "cap"])
        self.assertFalse(gated["writes_meta"])
        skipped = verify_before_write("Có 3 leads.", {"leads": 3}, {})
        self.assertEqual(skipped["mismatches"], ["preflight", "pin", "sac", "approval", "cap"])

    def test_verifier_stores_the_real_client_and_not_the_payload(self) -> None:
        url = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL")
        if not url:
            self.skipTest("no test database")
        import psycopg2

        from ptt_meta.agent_roles import TEMPLATE, verify_before_write

        conn = psycopg2.connect(url)
        conn.autocommit = True
        sql = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-roles.sql").read_text(encoding="utf-8")
        try:
            with conn.cursor() as cur:
                _apply(cur, sql)
            result = verify_before_write(
                "Có 4 leads.",
                {"leads": 3},
                CLEAR,
                conn=conn,
                tenant_id=TENANT,
                client_id=CLIENT,
            )
            self.assertEqual(result["text"], TEMPLATE)
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT client_id::text, masked_note FROM meta_agent_role_runs WHERE tenant_id = %s::uuid",
                    (TENANT,),
                )
                row = cur.fetchone()
                cur.execute(
                    "SELECT mismatches::text FROM meta_verifier_results WHERE tenant_id = %s::uuid AND report_kind = 'gd2-role'",
                    (TENANT,),
                )
                stored = cur.fetchone()
            self.assertEqual(row[0], CLIENT)
            self.assertNotIn("4", row[1])
            self.assertIn("count", stored[0])
            self.assertNotIn("00000000-0000-4000-8000-000000000000", row[0])
        finally:
            with conn.cursor() as cur:
                cur.execute("DELETE FROM meta_agent_role_runs WHERE tenant_id = %s::uuid", (TENANT,))
                cur.execute(
                    "DELETE FROM meta_verifier_results WHERE tenant_id = %s::uuid AND report_kind = 'gd2-role'",
                    (TENANT,),
                )
                down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-roles.down.sql").read_text(encoding="utf-8")
                _apply(cur, down)
            conn.close()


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
