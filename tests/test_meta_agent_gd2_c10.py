"""C10 review fixes: client preflight config, AUD-29 job, Unicode PDF, error class log.

The agent loop and shadow comparison are covered after those fixes.
"""
from __future__ import annotations

import logging
import os
import unittest
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from ptt_meta.audit_stub import ListAuditSink, get_audit_sink, set_audit_sink
from ptt_meta.autonomy import ActorSession
from ptt_meta.policy_params import policy_param
from ptt_meta.preflight import (
    STATUS_APPROVED,
    STATUS_DRAFT,
    TrustedConfig,
    approve_client_preflight,
    declare_client_preflight,
    load_trusted,
)
from ptt_meta.tenant_scope import tenant_context

ROOT = Path(__file__).resolve().parents[1]
TENANT_A = "00000000-0000-4000-8000-0000000000a1"
TENANT_B = "00000000-0000-4000-8000-0000000000b1"
CLIENT_A = "00000000-0000-4000-8000-0000000000c1"
CLIENT_B = "00000000-0000-4000-8000-0000000000c2"


class ScriptConn:
    def __init__(self, config_row=None, sac_row=None, dictionary=None) -> None:
        self.config_row = config_row
        self.sac_row = sac_row
        self.dictionary = dictionary or []
        self.calls: list[tuple[str, object]] = []
        self.last = ""
        self.fail_on = ""
        self.error: Exception | None = None

    def cursor(self):
        return self

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def execute(self, sql, params=None):
        if self.fail_on and self.fail_on in sql:
            raise self.error or RuntimeError("hidden")
        self.last = sql
        self.calls.append((sql, params))

    def fetchone(self):
        if "meta_client_preflight_config" in self.last and "SELECT industry" in self.last:
            return self.config_row
        if "meta_client_context" in self.last:
            return self.sac_row
        if "SELECT declared_by" in self.last:
            return self.sac_row
        return None

    def fetchall(self):
        if "meta_preflight_dictionaries" in self.last:
            return self.dictionary
        return []


class MemoryCatalog:
    def __init__(self) -> None:
        self.ads: list[dict] = []
        self.configs: dict[str, TrustedConfig] = {}
        self.saved: list[dict] = []
        self.reads = 0

    def running_ads(self):
        self.reads += 1
        return list(self.ads)

    def trusted(self, client_id: str) -> TrustedConfig:
        return self.configs.get(client_id, TrustedConfig(loaded=True, client_loaded=False))

    def save_finding(self, finding: dict) -> None:
        self.saved.append(dict(finding))


def _session(role: str, caps: tuple[str, ...], actor: str, client: str = CLIENT_A, tenant: str = TENANT_A) -> ActorSession:
    return ActorSession(tenant_id=tenant, client_id=client, actor_id=actor, role=role, caps=caps)


class TestClientPreflightConfig(unittest.TestCase):
    def setUp(self) -> None:
        self.previous_sink = get_audit_sink()
        self.sink = ListAuditSink()
        set_audit_sink(self.sink)
        self.previous_flag = os.environ.get("PTT_META_AGENT_PREFLIGHT_ENABLED")
        os.environ["PTT_META_AGENT_PREFLIGHT_ENABLED"] = "1"

    def tearDown(self) -> None:
        set_audit_sink(self.previous_sink)
        if self.previous_flag is None:
            os.environ.pop("PTT_META_AGENT_PREFLIGHT_ENABLED", None)
        else:
            os.environ["PTT_META_AGENT_PREFLIGHT_ENABLED"] = self.previous_flag

    def test_load_uses_approved_client_config_not_the_draft_or_global_list(self) -> None:
        import ptt_meta.preflight as preflight

        conn = ScriptConn(
            config_row=("bat_dong_san", ["khach.example"], ["VN"]),
            sac_row=(["HOUSING"], "VN"),
            dictionary=[("đảm bảo", "BLOCK")],
        )
        original = preflight.policy_param

        def fake_param(key: str):
            if key == "geo.allowed_locations":
                return type("Param", (), {"value": ["US"]})()
            return original(key)

        preflight.policy_param = fake_param
        try:
            with tenant_context(TENANT_A):
                loaded = load_trusted(
                    conn,
                    {
                        "client_id": CLIENT_A,
                        "industry": "khac",
                        "content_language": "en",
                        "allowed_domains": ["evil.test"],
                        "allowed_locations": ["US"],
                    },
                )
        finally:
            preflight.policy_param = original
        self.assertEqual(loaded.industry, "bat_dong_san")
        self.assertEqual(loaded.allowed_domains, ["khach.example"])
        self.assertEqual(loaded.allowed_locations, ["VN"])
        self.assertIsNone(policy_param("geo.allowed_locations").value)
        dictionary_calls = [item for item in conn.calls if "meta_preflight_dictionaries" in item[0]]
        self.assertEqual(len(dictionary_calls), 1)
        self.assertNotIn("content_language", dictionary_calls[0][0])
        self.assertEqual(dictionary_calls[0][1], (TENANT_A, CLIENT_A, "bat_dong_san"))
        config_call = [item for item in conn.calls if "meta_client_preflight_config" in item[0]][0]
        self.assertIn("status = %s", config_call[0])
        self.assertEqual(config_call[1][-1], STATUS_APPROVED)

    def test_missing_industry_does_not_pass_the_term_check(self) -> None:
        from ptt_meta.preflight import run_preflight

        result = run_preflight(
            {"text": "can ho", "client_id": CLIENT_A},
            trusted=TrustedConfig(loaded=True, dictionary=[{"term": "can ho", "severity": "BLOCK"}], industry=None, client_loaded=True),
        )
        self.assertEqual(result["checks"][0]["verdict"], "BLOCK")
        self.assertIn("ngành", result["checks"][0]["reason"])

    def test_declare_is_a_draft_and_only_another_approver_can_approve(self) -> None:
        conn = ScriptConn()
        denied = declare_client_preflight(
            conn,
            session=_session("client_viewer", ("client_portal:read",), "viewer-1"),
            industry="bat_dong_san",
            allowed_domains=["khach.example"],
            allowed_locations=["VN"],
        )
        self.assertEqual(denied["error"], "role_denied")
        declared = declare_client_preflight(
            conn,
            session=_session("account_manager", ("meta_agent_preflight:declare",), "am-1"),
            industry="bat_dong_san",
            allowed_domains=["khach.example"],
            allowed_locations=["VN"],
        )
        self.assertTrue(declared["ok"])
        self.assertEqual(declared["status"], STATUS_DRAFT)
        insert = [item for item in conn.calls if "INSERT INTO meta_client_preflight_config" in item[0]][-1]
        self.assertEqual(insert[1][-1], STATUS_DRAFT)
        self.assertEqual(self.sink.events[-1].action, "client_preflight_declare")
        self.assertNotIn("khach.example", str(self.sink.events[-1]))
        conn.sac_row = ("am-1", STATUS_DRAFT)
        same = approve_client_preflight(
            conn,
            session=_session("approver", ("meta_campaign_write:approve_high",), "am-1"),
            row_id=declared["id"],
        )
        self.assertEqual(same["error"], "creator_cannot_approve")
        conn.sac_row = ("am-1", STATUS_DRAFT)
        approved = approve_client_preflight(
            conn,
            session=_session("approver", ("meta_campaign_write:approve_high",), "approver-2"),
            row_id=declared["id"],
        )
        self.assertTrue(approved["ok"])
        self.assertEqual(approved["status"], STATUS_APPROVED)
        self.assertEqual(self.sink.events[-1].action, "client_preflight_approve")

    def test_load_failure_logs_the_exception_class_only(self) -> None:
        conn = ScriptConn()
        conn.fail_on = "meta_client_preflight_config"
        conn.error = RuntimeError("lead@example.com")
        with tenant_context(TENANT_A):
            with self.assertLogs("ptt_meta.preflight", level=logging.WARNING) as caught:
                loaded = load_trusted(conn, {"client_id": CLIENT_A})
        self.assertFalse(loaded.loaded)
        blob = " ".join(caught.output)
        self.assertIn("RuntimeError", blob)
        self.assertNotIn("lead@example.com", blob)
        self.assertNotIn("example.com", blob)

    def test_migration_up_down_up_and_rls(self) -> None:
        up = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-client-preflight.sql").read_text(encoding="utf-8")
        down = (ROOT / "docs/specs/2026-12-15-meta-agent-gd2-client-preflight.down.sql").read_text(encoding="utf-8")
        self.assertNotIn("INSERT INTO meta_client_preflight_config", up)
        self.assertIn("FORCE ROW LEVEL SECURITY", up)
        self.assertIn("DROP TABLE IF EXISTS meta_client_preflight_config", down)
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
                _apply(cur, down)
                _apply(cur, up)
                _apply(cur, down)
                _apply(cur, up)
                cur.execute("SELECT COUNT(*) FROM meta_client_preflight_config")
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute(
                    """
                    SELECT c.relrowsecurity, c.relforcerowsecurity, p.polname
                    FROM pg_class c
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    LEFT JOIN pg_policy p ON p.polrelid = c.oid AND p.polname = %s
                    WHERE n.nspname = 'public' AND c.relname = 'meta_client_preflight_config'
                    """,
                    ("ptt_meta_tenant_meta_client_preflight_config",),
                )
                rls, force, policy = cur.fetchone()
                self.assertTrue(rls)
                self.assertTrue(force)
                self.assertEqual(policy, "ptt_meta_tenant_meta_client_preflight_config")
                row_a = str(uuid4())
                row_b = str(uuid4())
                cur.execute(
                    """
                    INSERT INTO meta_client_preflight_config (
                        id, tenant_id, client_id, industry, allowed_domains, allowed_locations, declared_by, status
                    ) VALUES
                        (%s::uuid, %s::uuid, %s::uuid, NULL, NULL, NULL, 'am-a', 'nháp'),
                        (%s::uuid, %s::uuid, %s::uuid, NULL, NULL, NULL, 'am-b', 'nháp')
                    """,
                    (row_a, TENANT_A, CLIENT_A, row_b, TENANT_B, CLIENT_B),
                )
                cur.execute("SELECT set_config('app.tenant_id', %s, false)", (TENANT_A,))
                cur.execute(
                    """
                    SELECT COUNT(*) FROM meta_client_preflight_config
                    WHERE tenant_id::text = current_setting('app.tenant_id', true)
                    """
                )
                self.assertEqual(cur.fetchone()[0], 1)
                cur.execute("SELECT rolsuper FROM pg_roles WHERE rolname = current_user")
                superuser = bool(cur.fetchone()[0])
                cur.execute("SELECT set_config('app.meta_tenant_rls', 'on', false)")
                if not superuser:
                    cur.execute("SELECT COUNT(*) FROM meta_client_preflight_config")
                    self.assertEqual(cur.fetchone()[0], 1)
                _apply(cur, down)
        finally:
            conn.close()


class TestLandingAuditJob(unittest.TestCase):
    def setUp(self) -> None:
        self.previous = os.environ.get("PTT_META_AGENT_PREFLIGHT_ENABLED")
        self.previous_alert = os.environ.get("PTT_META_AGENT_ALERT_DISPATCH_ENABLED")
        os.environ["PTT_META_AGENT_PREFLIGHT_ENABLED"] = "1"
        os.environ.pop("PTT_META_AGENT_ALERT_DISPATCH_ENABLED", None)

    def tearDown(self) -> None:
        if self.previous is None:
            os.environ.pop("PTT_META_AGENT_PREFLIGHT_ENABLED", None)
        else:
            os.environ["PTT_META_AGENT_PREFLIGHT_ENABLED"] = self.previous
        if self.previous_alert is None:
            os.environ.pop("PTT_META_AGENT_ALERT_DISPATCH_ENABLED", None)
        else:
            os.environ["PTT_META_AGENT_ALERT_DISPATCH_ENABLED"] = self.previous_alert

    def test_payload_ads_and_trusted_are_ignored(self) -> None:
        from ptt_jobs.handlers.meta_landing_audit import run_meta_landing_audit_job

        catalog = MemoryCatalog()
        payload_trusted = TrustedConfig(
            loaded=True,
            industry="bat_dong_san",
            allowed_domains=["example.com"],
            allowed_locations=["VN"],
            client_loaded=True,
            dictionary=[],
        )
        result = run_meta_landing_audit_job(
            {
                "tenant_id": TENANT_A,
                "ads": [{"id": "ad-payload", "client_id": CLIENT_A, "landing_url": "https://10.0.0.8/"}],
                "trusted": payload_trusted,
            },
            catalog=catalog,
        )
        self.assertEqual(result["findings"], [])
        self.assertEqual(catalog.saved, [])
        self.assertEqual(result["write_requests"], [])

    def test_empty_tenant_stops(self) -> None:
        from ptt_jobs.handlers.meta_landing_audit import run_meta_landing_audit_job

        catalog = MemoryCatalog()
        catalog.ads = [{"id": "ad-1", "client_id": CLIENT_A}]
        result = run_meta_landing_audit_job({"tenant_id": "  ", "ads": catalog.ads}, catalog=catalog)
        self.assertEqual(result["reason"], "tenant_required")
        self.assertEqual(result["findings"], [])
        self.assertEqual(catalog.reads, 0)

    def test_unconfigured_client_is_one_finding_and_configured_ads_are_saved_per_object(self) -> None:
        from ptt_meta.alert_dispatch import MemoryDispatchStore
        from ptt_jobs.handlers.meta_landing_audit import run_meta_landing_audit_job

        catalog = MemoryCatalog()
        catalog.ads = [
            {"id": "ad-1", "client_id": CLIENT_A, "landing_url": "https://10.0.0.8/a"},
            {"id": "ad-2", "client_id": CLIENT_A, "landing_url": "https://10.0.0.9/a"},
            {"id": "ad-3", "client_id": CLIENT_A, "landing_url": "https://192.168.0.1/a"},
        ]
        result = run_meta_landing_audit_job({"tenant_id": TENANT_A, "ads": catalog.ads, "trusted": {"loaded": True}}, catalog=catalog)
        self.assertEqual(len(result["findings"]), 1)
        self.assertEqual(result["findings"][0]["evidence"], "chưa cấu hình")
        self.assertEqual(result["findings"][0]["object_id"], CLIENT_A)
        self.assertEqual(catalog.saved, result["findings"])
        self.assertEqual(result["findings"][0]["dedupe_key"], f"aud-29:{TENANT_A}:{CLIENT_A}:{CLIENT_A}")

        catalog.configs[CLIENT_A] = TrustedConfig(
            loaded=True,
            industry="bat_dong_san",
            allowed_domains=["khach.example"],
            allowed_locations=["VN"],
            dictionary=[],
            client_loaded=True,
            sac_categories=["NONE"],
            advertiser_country="VN",
        )
        catalog.ads = [
            {"id": "ad-1", "client_id": CLIENT_A, "landing_url": "https://other.example/a", "text": "nha"},
            {"id": "ad-2", "client_id": CLIENT_B, "landing_url": "https://other.example/b", "text": "nha"},
        ]
        catalog.configs[CLIENT_B] = catalog.configs[CLIENT_A]
        catalog.saved = []
        os.environ["PTT_META_AGENT_ALERT_DISPATCH_ENABLED"] = "1"
        store = MemoryDispatchStore()
        moment = datetime(2026, 12, 15, tzinfo=timezone.utc)
        result = run_meta_landing_audit_job(
            {"tenant_id": TENANT_A, "ads": [{"id": "payload-only"}], "trusted": TrustedConfig(loaded=False)},
            catalog=catalog,
            notify_store=store,
            now=moment,
        )
        self.assertEqual(len(result["findings"]), 2)
        self.assertEqual(catalog.saved, result["findings"])
        keys = {row["dedupe_key"] for row in result["findings"]}
        self.assertEqual(
            keys,
            {
                f"aud-29:{TENANT_A}:{CLIENT_A}:ad-1",
                f"aud-29:{TENANT_A}:{CLIENT_B}:ad-2",
            },
        )
        self.assertNotIn("aud-29", keys)
        self.assertEqual({row.dedupe_key for row in store.rows}, keys)
        other = run_meta_landing_audit_job({"tenant_id": TENANT_B}, catalog=catalog, now=moment)
        self.assertTrue(all(row["dedupe_key"].startswith(f"aud-29:{TENANT_B}:") for row in other["findings"]))
        self.assertEqual(other["write_requests"], [])


def _apply(cur, sql: str) -> None:
    for statement in _statements(sql):
        cur.execute(statement)


def _statements(sql: str) -> list[str]:
    parts: list[str] = []
    current: list[str] = []
    for line in sql.splitlines():
        if line.strip().startswith("--"):
            continue
        current.append(line)
        if line.rstrip().endswith(";"):
            text = "\n".join(current).strip()
            if text:
                parts.append(text)
            current = []
    tail = "\n".join(current).strip()
    if tail:
        parts.append(tail)
    return parts


if __name__ == "__main__":
    unittest.main()
