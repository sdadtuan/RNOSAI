"""C14: roles stay inside an allowlist and the verifier blocks a bad number."""
from __future__ import annotations

import os
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TENANT = "00000000-0000-4000-8000-0000000000a1"
CLIENT = "00000000-0000-4000-8000-0000000000c1"
CLEAR = {"preflight": "PASS", "pin": "unpinned", "sac": "PASS", "needs_approval": False, "over_cap": False}
NUMBERS = {
    "numbers": [
        {"type": "count", "value": 3, "ref": "leads-a"},
        {"type": "count", "value": 9, "ref": "leads-b"},
        {"type": "money", "value": 1000, "ref": "spend-a"},
        {"type": "money", "value": 1500000, "ref": "spend-b"},
        {"type": "money", "value": "1500.50", "ref": "spend-c"},
        {"type": "rate", "value": "0.125", "unit": "fraction", "ref": "ctr-a"},
        {"type": "rate", "value": "0.005", "unit": "fraction", "ref": "ctr-b"},
        {"type": "rate", "value": "1.0", "unit": "percent", "ref": "ctr-c"},
    ],
    "dates": ["2026-12-15"],
}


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
        disabled = run_role("Reporter", task="narrate")
        self.assertEqual(disabled["reason"], "llm_disabled")
        self.assertFalse(disabled["llm"])
        self.assertEqual(model_route("Analyst")["model"], "claude-sonnet-5-5")
        self.assertEqual(policy_param("agents.model_routing.light").value, "claude-haiku-5-5")
        self.assertEqual(policy_param("agents.role_monthly_cap_usd").value["media_buyer"], "25")
        self.assertIsNone(policy_param("agents.model_routing.fallback_provider").value)
        self.assertFalse(handoff("Analyst", "Reporter", "viết tự do")["ok"])
        self.assertTrue(handoff("Analyst", "Reporter", {"kind": "finding", "id": "f-1"})["ok"])

    def test_verifier_blocks_a_wrong_number_and_does_not_open_a_gate(self) -> None:
        from ptt_meta.agent_roles import TEMPLATE, verify_before_write

        good = verify_before_write(
            "Có 3 leads và 1000 VND. Tỷ lệ 12.5%. Ngày 2026-12-15.",
            NUMBERS,
            CLEAR,
        )
        self.assertTrue(good["ok"])
        self.assertIsNone(good["alert"])
        many = verify_before_write("A 3 leads. B 9 leads.", NUMBERS, CLEAR)
        self.assertTrue(many["ok"])
        bad = verify_before_write("Có 4 leads và 1000 VND.", NUMBERS, CLEAR)
        self.assertFalse(bad["ok"])
        self.assertEqual(bad["text"], TEMPLATE)
        self.assertNotIn("4", bad["text"])
        self.assertIn("count", bad["mismatches"])
        self.assertEqual(bad["alert"]["message"], TEMPLATE)
        self.assertFalse(bad["alert"]["sent"])
        unsourced = verify_before_write("Tăng 12.", NUMBERS, CLEAR)
        self.assertIn("unsourced", unsourced["mismatches"])
        rate = verify_before_write("Tỷ lệ 13%.", NUMBERS, CLEAR)
        self.assertIn("rate", rate["mismatches"])
        half = verify_before_write("Tỷ lệ 0,5%.", NUMBERS, CLEAR)
        self.assertTrue(half["ok"])
        one_percent = verify_before_write("Tỷ lệ 1,0%.", NUMBERS, CLEAR)
        self.assertTrue(one_percent["ok"])
        fraction_one = verify_before_write(
            "Tỷ lệ 1,0%.",
            {"numbers": [{"type": "rate", "value": "1", "unit": "fraction", "ref": "ctr"}]},
            CLEAR,
        )
        self.assertIn("rate", fraction_one["mismatches"])
        missing_unit = verify_before_write(
            "Tỷ lệ 12.5%.",
            {"numbers": [{"type": "rate", "value": "0.125", "ref": "ctr"}]},
            CLEAR,
        )
        self.assertIn("rate_unit", missing_unit["mismatches"])
        vi_money = verify_before_write("Chi 1.500.000 đ và 1.500.000 VND.", NUMBERS, CLEAR)
        self.assertTrue(vi_money["ok"])
        en_money = verify_before_write("Chi 1,500,000 VND và 1,500.50 VND.", NUMBERS, CLEAR)
        self.assertTrue(en_money["ok"])
        vi_decimal = verify_before_write("Chi 1.500,50 đ.", NUMBERS, CLEAR)
        self.assertTrue(vi_decimal["ok"])
        dated = verify_before_write("Ngày 2026-12-16.", NUMBERS, CLEAR)
        self.assertIn("date", dated["mismatches"])
        gated = verify_before_write(
            "Có 3 leads.",
            NUMBERS,
            {"preflight": "BLOCK", "pin": "unknown", "sac": "BLOCK", "needs_approval": True, "over_cap": True},
        )
        self.assertFalse(gated["ok"])
        self.assertFalse(gated["loosens_gates"])
        self.assertEqual(gated["mismatches"], ["preflight", "pin", "sac", "approval", "cap"])
        self.assertFalse(gated["writes_meta"])
        skipped = verify_before_write("Có 3 leads.", NUMBERS, {})
        self.assertEqual(skipped["mismatches"], ["preflight", "pin", "sac", "approval", "cap"])
        from ptt_meta.autonomy import PinState

        self.assertIn("pin", verify_before_write("Có 3 leads.", NUMBERS, {**CLEAR, "pin": "known"})["mismatches"])
        self.assertIn("pin", verify_before_write("Có 3 leads.", NUMBERS, {**CLEAR, "pin": "clear"})["mismatches"])
        self.assertIn("pin", verify_before_write("Có 3 leads.", NUMBERS, {**CLEAR, "pin": "unknown"})["mismatches"])
        pinned = verify_before_write(
            "Có 3 leads.",
            NUMBERS,
            {**CLEAR, "pin": {"state": "known", "ids": ["ad-1"], "object_id": "ad-1"}},
        )
        self.assertIn("pin", pinned["mismatches"])
        free = verify_before_write(
            "Có 3 leads.",
            NUMBERS,
            {**CLEAR, "pin": {"state": "known", "ids": ["ad-2"], "object_id": "ad-1"}},
        )
        self.assertTrue(free["ok"])
        self.assertTrue(
            verify_before_write("Có 3 leads.", NUMBERS, {**CLEAR, "pin": PinState("known", frozenset(), None)})["ok"]
        )
        held = verify_before_write(
            "Có 3 leads.",
            NUMBERS,
            {**CLEAR, "pin": PinState("known", frozenset({"ad-1"}), None)},
        )
        self.assertIn("pin", held["mismatches"])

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
                NUMBERS,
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
