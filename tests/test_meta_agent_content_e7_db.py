"""Content Agent E7 on Postgres. Throwaway DB only: name contains test, port is not 5432/5433.

Application queries use a NOSUPERUSER NOBYPASSRLS role. Graph, clock and token decrypt are fakes.
"""
from __future__ import annotations

import json
import logging
import os
import subprocess
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest import mock
from urllib.parse import urlparse

from ptt_meta.content_channels import ChannelError, ContentChannels
from ptt_meta.content_channels_api import dispatch_channels
from tests.meta_agent_net_guard import block_outbound_network
from tests.test_meta_agent_content_e7 import FakeGraph
from tests.test_meta_agent_gd3_d3_db import _connect, _run

ROOT = Path(__file__).resolve().parents[1]
UP = ROOT / "docs" / "specs" / "2026-12-27-meta-agent-content-e7-channels.sql"
DOWN = ROOT / "docs" / "specs" / "2026-12-27-meta-agent-content-e7-channels.down.sql"
E6_UP = ROOT / "docs" / "specs" / "2026-12-26-meta-agent-content-e6-approval.sql"
E5_UP = ROOT / "docs" / "specs" / "2026-12-25-meta-agent-content-e5-assets.sql"
E4_UP = ROOT / "docs" / "specs" / "2026-12-24-meta-agent-content-e4-compliance.sql"
E3_UP = ROOT / "docs" / "specs" / "2026-12-23-meta-agent-content-e3-generation.sql"
URL_ENV = "PTT_META_CONTENT_E7_TEST_DATABASE_URL"
APP = "content_e7_rls_app"
TENANT_A = "e7000000-0000-4000-8000-00000000000a"
TENANT_B = "e7000000-0000-4000-8000-00000000000b"
CLIENT_A = "e7000000-0000-4000-8000-0000000000ca"
CLIENT_A2 = "e7000000-0000-4000-8000-0000000000cc"
CLIENT_B = "e7000000-0000-4000-8000-0000000000cb"
PSQL = os.environ.get("PSQL", "/opt/homebrew/opt/postgresql@17/bin/psql")
PLAINTEXT = "fake-e7-db-token-value"
FLAGS = {
    "PTT_META_AGENT_CONTENT_CHANNEL_CONNECT_ENABLED": "1",
    "PTT_META_AGENT_AUDIT_LOG_ENABLED": "1",
    "PTT_META_GRAPH_VERSION": "v21.0",
    "PTT_TOKEN_VAULT_KEY": "e7-test-vault-key-not-production",
    "PTT_META_AGENT_AUDIT_RULES_ENABLED": "0",
}
CLOCK = datetime(2026, 12, 25, 2, 0, tzinfo=timezone.utc)

TABLES = (
    "meta_connections", "publish_targets", "clients", "tenants",
    "tenant_role_assignments", "tenant_role_templates", "meta_agent_audit_log",
    "meta_audit_findings",
)


def _require_safe_url() -> str:
    url = os.environ.get(URL_ENV, "").strip()
    if not url:
        raise unittest.SkipTest(f"{URL_ENV} is not set")
    parsed = urlparse(url)
    if "test" not in parsed.path.rsplit("/", 1)[-1]:
        raise unittest.SkipTest("database name must contain 'test'")
    if parsed.port in (None, 5432, 5433):
        raise unittest.SkipTest("refusing ports 5432/5433")
    return url


class _Who:
    def __init__(self, *, kind="staff", actor="admin-a", tenant=TENANT_A, client_scope="*"):
        self.kind = kind
        self.actor = actor
        self.tenant = tenant
        self.client = ""
        self.client_scope = client_scope


class _Deps:
    def __init__(self, connect, transport=None, decrypt=None, environ=None):
        self.connect = connect
        self.environ = environ or FLAGS
        self.clock = lambda: CLOCK
        self.content_channel_transport = transport
        self.content_channel_decrypt = decrypt


def setUpModule() -> None:
    url = _require_safe_url()
    admin = _connect(url)
    try:
        _run(admin, E3_UP)
        _run(admin, E4_UP)
        _run(admin, E5_UP)
        _run(admin, E6_UP)
        _run(admin, UP)
        with admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP,))
            if cur.fetchone():
                cur.execute(f"DROP OWNED BY {APP}")
                cur.execute(f"DROP ROLE {APP}")
            cur.execute(f"CREATE ROLE {APP} LOGIN NOSUPERUSER NOBYPASSRLS")
            for table in TABLES:
                cur.execute(
                    "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = %s",
                    (table,),
                )
                if cur.fetchone():
                    cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {table} TO {APP}")
            cur.execute("SELECT to_regprocedure('ptt_meta_k0_active()')")
            if cur.fetchone()[0] is not None:
                cur.execute(f"GRANT EXECUTE ON FUNCTION ptt_meta_k0_active() TO {APP}")
    finally:
        admin.close()


class _Base(unittest.TestCase):
    url: str
    admin: Any

    @classmethod
    def setUpClass(cls) -> None:
        cls.url = _require_safe_url()
        cls.admin = _connect(cls.url)
        cls.flags = mock.patch.dict(os.environ, FLAGS)
        cls.flags.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.flags.stop()
        cls.admin.close()

    def app_connect(self) -> Any:
        conn = _connect(self.url, autocommit=False)
        with conn.cursor() as cur:
            cur.execute(f"SET ROLE {APP}")
        conn.commit()
        return conn

    def service(self, transport=None, decrypt=None) -> ContentChannels:
        return ContentChannels(
            self.app_connect, clock=lambda: CLOCK, environ=FLAGS, transport=transport, decrypt=decrypt,
        )

    def setUp(self) -> None:
        _run(self.admin, UP)
        with self.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (APP,))
            if cur.fetchone():
                for table in TABLES:
                    cur.execute(
                        "SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = %s",
                        (table,),
                    )
                    if cur.fetchone():
                        cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {table} TO {APP}")
            for tenant, name in ((TENANT_A, "A"), (TENANT_B, "B")):
                cur.execute(
                    "INSERT INTO tenants (id, name, status) VALUES (%s, %s, 'active') ON CONFLICT DO NOTHING",
                    (tenant, f"FAKE {name}"),
                )
            for client, tenant, code in (
                (CLIENT_A, TENANT_A, "E7-A"), (CLIENT_A2, TENANT_A, "E7-A2"), (CLIENT_B, TENANT_B, "E7-B"),
            ):
                cur.execute(
                    "INSERT INTO clients (id, code, name, tenant_id) VALUES (%s, %s, %s, %s) ON CONFLICT DO NOTHING",
                    (client, code, f"FAKE {code}", tenant),
                )
            cur.execute("DELETE FROM publish_targets WHERE tenant_id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            cur.execute("DELETE FROM meta_connections WHERE tenant_id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            cur.execute("DELETE FROM tenant_role_assignments WHERE tenant_id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            cur.execute("SET session_replication_role = replica")
            cur.execute("DELETE FROM meta_agent_audit_log WHERE tenant_id = ANY(%s::uuid[])", ([TENANT_A, TENANT_B],))
            cur.execute("SET session_replication_role = origin")
            for user, role, tenant in (
                ("admin-a", "admin_tenant", TENANT_A),
                ("viewer-a", "editor", TENANT_A),
                ("admin-b", "admin_tenant", TENANT_B),
            ):
                cur.execute(
                    "INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, %s)",
                    (str(uuid.uuid4()), tenant, user, role),
                )

    def _psql(self, user: str, path: Path, single: bool = False) -> subprocess.CompletedProcess[str]:
        parsed = urlparse(self.url)
        env = os.environ.copy()
        env["PGPASSWORD"] = ""
        cmd = [PSQL, "-h", parsed.hostname or "127.0.0.1", "-p", str(parsed.port), "-U", user,
               "-d", parsed.path.rsplit("/", 1)[-1], "-v", "ON_ERROR_STOP=1"]
        if single:
            cmd.append("-1")
        cmd.extend(["-f", str(path)])
        return subprocess.run(cmd, capture_output=True, text=True, env=env)


class TestMigration(_Base):
    def test_up_twice_down_twice_up(self) -> None:
        self.assertEqual(self._psql("postgres", UP).returncode, 0)
        self.assertEqual(self._psql("postgres", UP, single=True).returncode, 0)
        conn = self.service().register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
        )
        refused = self._psql("postgres", DOWN)
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("refusing", (refused.stderr or "") + (refused.stdout or ""))
        with self.admin.cursor() as cur:
            cur.execute("SELECT relforcerowsecurity FROM pg_class WHERE relname = 'meta_connections'")
            self.assertTrue(cur.fetchone()[0])
            cur.execute("DELETE FROM publish_targets")
            cur.execute("DELETE FROM meta_connections")
        self.assertEqual(self._psql("postgres", DOWN).returncode, 0)
        self.assertEqual(self._psql("postgres", DOWN, single=True).returncode, 0)
        self.assertEqual(self._psql("postgres", UP).returncode, 0)
        with self.admin.cursor() as cur:
            cur.execute("SELECT caps FROM tenant_role_templates WHERE role_code = 'admin_tenant'")
            caps = cur.fetchone()[0]
            self.assertIn("content_channel:view", caps)
            self.assertIn("content_channel:manage", caps)
        self.assertTrue(conn["has_token"])

    def test_rerun_e1_to_e6_after_e7(self) -> None:
        e1 = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-gd1-schema.sql"
        e2 = ROOT / "docs" / "specs" / "2026-12-22-meta-agent-content-e2-planning.sql"
        for path in (e1, e2, E3_UP, E4_UP, E5_UP, E6_UP, UP):
            result = self._psql("postgres", path)
            self.assertEqual(result.returncode, 0, result.stderr)


class TestChannelFlow(_Base):
    def test_token_is_ciphertext_and_never_returned(self) -> None:
        with block_outbound_network():
            row = self.service().register_connection(
                TENANT_A, "admin-a",
                {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
            )
        dumped = json.dumps(row)
        self.assertNotIn(PLAINTEXT, dumped)
        self.assertNotIn("token_encrypted", dumped)
        self.assertTrue(row["has_token"])
        with self.admin.cursor() as cur:
            cur.execute("SELECT token_encrypted FROM meta_connections WHERE id = %s", (row["id"],))
            blob = bytes(cur.fetchone()[0])
        self.assertNotEqual(blob, PLAINTEXT.encode())
        self.assertNotIn(PLAINTEXT.encode(), blob)

    def test_vault_unconfigured_stores_nothing(self) -> None:
        with mock.patch.dict(os.environ, {"PTT_TOKEN_VAULT_KEY": ""}):
            with self.assertRaises(ChannelError) as caught:
                self.service().register_connection(
                    TENANT_A, "admin-a",
                    {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
                )
        self.assertEqual(caught.exception.code, "vault_unconfigured")
        with self.admin.cursor() as cur:
            cur.execute("SELECT count(*) FROM meta_connections")
            self.assertEqual(cur.fetchone()[0], 0)

    def test_unsupported_login_and_channel_mismatch(self) -> None:
        with self.assertRaises(ChannelError) as caught:
            self.service().register_connection(
                TENANT_A, "admin-a",
                {"client_id": CLIENT_A, "login_type": "instagram_business_login", "access_token": PLAINTEXT},
            )
        self.assertEqual(caught.exception.code, "login_type_unsupported")
        unified = self.service().register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
        )
        with self.assertRaises(ChannelError) as mismatch:
            self.service().connect_target(
                TENANT_A, "admin-a",
                {"client_id": CLIENT_A, "connection_id": unified["id"], "channel": "fb_page", "page_id": "111222"},
            )
        self.assertEqual(mismatch.exception.code, "login_type_mismatch")

    def test_ig_personal_and_system_user_are_refused(self) -> None:
        fake = FakeGraph()

        def personal(url, headers):
            status, body = fake(url, headers)
            if urlparse(url).path.endswith("/17890001"):
                return 200, {"id": "17890001", "account_type": "PERSONAL"}
            return status, body

        connection = self.service(transport=personal).register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
        )
        with self.assertRaises(ChannelError) as caught:
            self.service(transport=personal).connect_target(
                TENANT_A, "admin-a",
                {"client_id": CLIENT_A, "connection_id": connection["id"], "channel": "ig", "ig_user_id": "17890001"},
            )
        self.assertEqual(caught.exception.code, "ig_not_professional")
        with self.assertRaises(ChannelError) as system:
            self.service(transport=FakeGraph()).connect_target(
                TENANT_A, "admin-a",
                {"client_id": CLIENT_A, "connection_id": connection["id"], "channel": "ig", "ig_user_id": "999000"},
            )
        self.assertEqual(system.exception.code, "ig_user_id_invalid")
        with self.admin.cursor() as cur:
            cur.execute("SELECT count(*) FROM publish_targets")
            self.assertEqual(cur.fetchone()[0], 0)

    def test_business_ig_and_page_connect_with_fake_graph(self) -> None:
        fake = FakeGraph()
        ig_conn = self.service(transport=fake).register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT,
             "token_expires_at": CLOCK + timedelta(days=30)},
        )
        ig = self.service(transport=fake).connect_target(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "connection_id": ig_conn["id"], "channel": "ig", "ig_user_id": "17890001"},
        )
        self.assertEqual(ig["account_type"], "BUSINESS")
        self.assertEqual(ig["login_type"], "unified")
        self.assertTrue(ig["aud33"]["clean"])
        page_conn = self.service(transport=fake).register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "login_type": "fb_login_business", "access_token": PLAINTEXT,
             "token_expires_at": CLOCK + timedelta(days=30)},
        )
        page = self.service(transport=fake).connect_target(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "connection_id": page_conn["id"], "channel": "fb_page", "page_id": "111222"},
        )
        self.assertEqual(page["login_type"], "fb_login_business")
        self.assertTrue(page["has_page_token"])
        self.assertNotIn("/me", [path for path in fake.paths if path == "/17890001"])
        self.assertTrue(all("graph.instagram.com" not in url for url in fake.urls))
        dumped = json.dumps({"ig": ig, "page": page})
        self.assertNotIn(PLAINTEXT, dumped)
        self.assertNotIn("page-token", dumped)

    def test_no_transport_leaves_unverified(self) -> None:
        connection = self.service().register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
        )
        with block_outbound_network():
            target = self.service().connect_target(
                TENANT_A, "admin-a",
                {"client_id": CLIENT_A, "connection_id": connection["id"], "channel": "ig", "ig_user_id": "17890001"},
            )
        self.assertEqual(target["status"], "unverified")
        self.assertFalse(target["aud33"]["clean"])
        self.assertIn("not_verified", {item["reason"] for item in target["aud33"]["findings"]})

    def test_disconnect_clears_ciphertext(self) -> None:
        connection = self.service().register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
        )
        self.service().connect_target(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "connection_id": connection["id"], "channel": "ig", "ig_user_id": "17890001"},
        )
        gone = self.service().disconnect_connection(TENANT_A, "admin-a", connection["id"])
        self.assertFalse(gone["has_token"])
        self.assertEqual(gone["status"], "disconnected")
        with self.admin.cursor() as cur:
            cur.execute("SELECT token_encrypted FROM meta_connections WHERE id = %s", (connection["id"],))
            self.assertIsNone(cur.fetchone()[0])
            cur.execute("SELECT status, page_token_encrypted FROM publish_targets WHERE connection_id = %s", (connection["id"],))
            status, blob = cur.fetchone()
            self.assertEqual(status, "disconnected")
            self.assertIsNone(blob)

    def test_scope_caps_and_client_kind(self) -> None:
        connection = self.service().register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
        )
        target = self.service().connect_target(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "connection_id": connection["id"], "channel": "ig", "ig_user_id": "17890001"},
        )
        empty = self.service().list_channels(TENANT_A, "admin-a", client_scope=[])
        self.assertEqual(empty["connections"], [])
        scoped = self.service().list_channels(TENANT_A, "admin-a", client_scope=[CLIENT_A2])
        self.assertEqual(scoped["connections"], [])
        with self.assertRaises(ChannelError) as denied:
            self.service().list_channels(TENANT_A, "admin-a", client_id=CLIENT_A, client_scope=[CLIENT_A2])
        self.assertEqual(denied.exception.status, 403)
        with self.assertRaises(ChannelError) as hidden:
            self.service().get_target(TENANT_A, "admin-a", target["id"], client_id=CLIENT_A, client_scope=[CLIENT_A2])
        self.assertEqual(hidden.exception.status, 404)
        with self.assertRaises(ChannelError) as refresh:
            self.service().refresh_target(TENANT_A, "admin-a", target["id"], client_scope=[CLIENT_A2])
        self.assertEqual(refresh.exception.status, 404)
        with self.assertRaises(ChannelError) as missing:
            self.service().list_channels(TENANT_A, "viewer-a")
        self.assertEqual(missing.exception.status, 403)
        status, body = dispatch_channels(
            _Deps(self.app_connect), _Who(kind="client"), "GET", "/content-channels", {}, b"",
        )
        self.assertEqual((status, body["error"]), (404, "not_found"))

    def test_other_client_connection_is_blocked(self) -> None:
        other = self.service().register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A2, "login_type": "unified", "access_token": PLAINTEXT},
        )
        with self.assertRaises(ChannelError) as caught:
            self.service().connect_target(
                TENANT_A, "admin-a",
                {"client_id": CLIENT_A, "connection_id": other["id"], "channel": "ig", "ig_user_id": "17890001"},
            )
        self.assertIn(caught.exception.code, {"connection_client_mismatch", "not_found"})
        self.assertEqual(caught.exception.status, 404 if caught.exception.code == "not_found" else 409)

    def test_rls_hides_other_tenant_and_requires_guc(self) -> None:
        self.service().register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
        )
        conn = self.app_connect()
        try:
            with conn.cursor() as cur:
                cur.execute("SELECT count(*) FROM meta_connections")
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_B,))
                cur.execute("SELECT count(*) FROM meta_connections")
                self.assertEqual(cur.fetchone()[0], 0)
                cur.execute("SELECT set_config('app.tenant_id', %s, true)", (TENANT_A,))
                cur.execute("SELECT count(*) FROM meta_connections")
                self.assertEqual(cur.fetchone()[0], 1)
                with self.assertRaises(Exception):
                    cur.execute(
                        """
                        INSERT INTO meta_connections (tenant_id, client_id, login_type, status)
                        VALUES (%s, %s, 'unified', 'unverified')
                        """,
                        (TENANT_A, CLIENT_B),
                    )
            conn.rollback()
        finally:
            conn.close()

    def test_refresh_disconnected_target_is_refused(self) -> None:
        fake = FakeGraph()
        connection = self.service(transport=fake).register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
        )
        first = self.service(transport=fake).connect_target(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "connection_id": connection["id"], "channel": "ig", "ig_user_id": "17890001"},
        )
        self.service().disconnect_target(TENANT_A, "admin-a", first["id"])
        second = self.service(transport=fake).connect_target(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "connection_id": connection["id"], "channel": "ig", "ig_user_id": "17890001"},
        )
        with self.assertRaises(ChannelError) as caught:
            self.service(transport=fake).refresh_target(TENANT_A, "admin-a", first["id"])
        self.assertEqual((caught.exception.status, caught.exception.code), (409, "target_disconnected"))
        with self.admin.cursor() as cur:
            cur.execute("SELECT status FROM publish_targets WHERE id = %s", (first["id"],))
            self.assertEqual(cur.fetchone()[0], "disconnected")
            cur.execute("SELECT status FROM publish_targets WHERE id = %s", (second["id"],))
            self.assertEqual(cur.fetchone()[0], "connected")

    def test_reconnect_cannot_change_login_type(self) -> None:
        row = self.service().register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
        )
        with self.assertRaises(ChannelError) as caught:
            self.service().register_connection(
                TENANT_A, "admin-a",
                {
                    "client_id": CLIENT_A, "connection_id": row["id"],
                    "login_type": "fb_login_business", "access_token": PLAINTEXT,
                },
            )
        self.assertEqual((caught.exception.status, caught.exception.code), (409, "login_type_mismatch"))
        with self.admin.cursor() as cur:
            cur.execute("SELECT login_type FROM meta_connections WHERE id = %s", (row["id"],))
            self.assertEqual(cur.fetchone()[0], "unified")

    def test_connect_target_refuses_disconnected_connection(self) -> None:
        connection = self.service().register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
        )
        self.service().disconnect_connection(TENANT_A, "admin-a", connection["id"])
        with self.assertRaises(ChannelError) as caught:
            self.service().connect_target(
                TENANT_A, "admin-a",
                {"client_id": CLIENT_A, "connection_id": connection["id"], "channel": "ig", "ig_user_id": "17890001"},
            )
        self.assertEqual((caught.exception.status, caught.exception.code), (409, "connection_disconnected"))
        with self.admin.cursor() as cur:
            cur.execute("SELECT count(*) FROM publish_targets WHERE connection_id = %s", (connection["id"],))
            self.assertEqual(cur.fetchone()[0], 0)

    def test_page_missing_from_accounts_never_connected(self) -> None:
        fake = FakeGraph()

        def readable_but_unlisted(url, headers):
            status, body = fake(url, headers)
            if urlparse(url).path.endswith("/333444"):
                return 200, {"id": "333444", "name": "Other", "tasks": ["CREATE_CONTENT", "MANAGE", "MODERATE"]}
            return status, body

        connection = self.service(transport=readable_but_unlisted).register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "login_type": "fb_login_business", "access_token": PLAINTEXT},
        )
        try:
            target = self.service(transport=readable_but_unlisted).connect_target(
                TENANT_A, "admin-a",
                {"client_id": CLIENT_A, "connection_id": connection["id"], "channel": "fb_page", "page_id": "333444"},
            )
        except ChannelError as caught:
            self.assertIn(caught.status, {400, 409})
            target = None
        if target is not None:
            self.assertNotEqual(target["status"], "connected")
            self.assertFalse(target["has_page_token"])
        with self.admin.cursor() as cur:
            cur.execute("SELECT status FROM publish_targets WHERE page_id = %s", ("333444",))
            row = cur.fetchone()
        if row is not None:
            self.assertNotEqual(row[0], "connected")

    def test_dispatch_blocks_real_channel_when_k0_db_active(self) -> None:
        with self.admin.cursor() as cur:
            cur.execute("SELECT to_regclass('public.meta_kill_switches')")
            if cur.fetchone()[0] is None:
                raise unittest.SkipTest("meta_kill_switches not present")
            cur.execute("UPDATE meta_kill_switches SET active = false WHERE level = 'K0' AND active")
            cur.execute(
                """
                INSERT INTO meta_kill_switches (id, tenant_id, level, scope_id, active, reason, actor, activated_at)
                VALUES (%s, %s::uuid, 'K0', NULL, true, 'e7-test', 'admin-a', %s)
                """,
                (str(uuid.uuid4()), TENANT_A, CLOCK),
            )
        real_flags = dict(FLAGS)
        real_flags["PTT_META_AGENT_CONTENT_PUBLISH_REAL_ENABLED"] = "1"
        real_flags["PTT_META_CONTENT_PILOT_TARGET_IDS"] = "111"
        status, body = dispatch_channels(
            _Deps(self.app_connect, environ=real_flags),
            _Who(actor="admin-a"),
            "GET",
            "/content-channels",
            {},
            b"",
        )
        self.assertEqual(status, 503)
        self.assertEqual(body["error"], "kill_switch_active:K0")
        with self.admin.cursor() as cur:
            cur.execute("UPDATE meta_kill_switches SET active = false WHERE level = 'K0' AND active")

    def test_bad_expiry_and_missing_client_do_not_500_or_leak(self) -> None:
        status, body = dispatch_channels(
            _Deps(self.app_connect), _Who(), "POST", "/content-channels/connections", {},
            json.dumps({
                "client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT,
                "token_expires_at": "yesterday",
            }).encode(),
        )
        self.assertEqual(status, 400)
        self.assertEqual(body["error"], "token_expires_at_invalid")
        self.assertNotIn(PLAINTEXT, json.dumps(body))
        logger = logging.getLogger("ptt_meta.content_channels")
        with self.assertLogs(logger, level="WARNING") as captured:
            logger.warning("channel check")
            missing_status, missing_body = dispatch_channels(
                _Deps(self.app_connect), _Who(), "POST", "/content-channels/connections", {},
                json.dumps({
                    "client_id": "e7000000-0000-4000-8000-00000000dead",
                    "login_type": "unified",
                    "access_token": PLAINTEXT,
                }).encode(),
            )
        self.assertIn(missing_status, {400, 404})
        self.assertNotEqual(missing_status, 500)
        dumped = json.dumps(missing_body) + "\n".join(captured.output)
        self.assertNotIn(PLAINTEXT, dumped)
        self.assertNotIn("token_encrypted", dumped)
        with self.admin.cursor() as cur:
            cur.execute("SELECT token_encrypted FROM meta_connections")
            blobs = [bytes(row[0]) for row in cur.fetchall() if row[0] is not None]
        for blob in blobs:
            self.assertNotIn(blob.hex(), dumped)
            self.assertNotIn(repr(blob), dumped)

    def test_client_scope_none_lists_nothing(self) -> None:
        self.service().register_connection(
            TENANT_A, "admin-a",
            {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
        )
        listed = self.service().list_channels(TENANT_A, "admin-a", client_scope=None)
        self.assertEqual(listed["connections"], [])
        self.assertEqual(listed["targets"], [])
        with self.assertRaises(ChannelError) as hidden:
            self.service().register_connection(
                TENANT_A, "admin-a",
                {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
                client_scope=None,
            )
        self.assertEqual(hidden.exception.status, 404)

    def test_logs_and_audit_do_not_contain_token(self) -> None:
        logger = logging.getLogger("ptt_meta.content_channels")
        with self.assertLogs(logger, level="WARNING") as captured:
            logger.warning("channel check")
            row = self.service().register_connection(
                TENANT_A, "admin-a",
                {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
            )
        self.assertNotIn(PLAINTEXT, "\n".join(captured.output))
        with self.admin.cursor() as cur:
            cur.execute("SELECT after_state::text FROM meta_agent_audit_log WHERE object_ref = %s", (row["id"],))
            found = cur.fetchone()
        if found:
            self.assertNotIn(PLAINTEXT, found[0] or "")


class TestOwnerMigration(_Base):
    def test_owner_role_reruns_without_single_transaction_flag(self) -> None:
        parsed = urlparse(self.url)
        owner = "content_e7_owner"
        with self.admin.cursor() as cur:
            cur.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (owner,))
            if cur.fetchone():
                cur.execute(f"REASSIGN OWNED BY {owner} TO postgres")
                cur.execute(f"DROP OWNED BY {owner}")
                cur.execute(f"DROP ROLE {owner}")
            cur.execute(f"CREATE ROLE {owner} LOGIN NOSUPERUSER NOBYPASSRLS")
            cur.execute(f"GRANT CREATE, USAGE ON SCHEMA public TO {owner}")
            for table in ("meta_connections", "publish_targets", "schema_migrations", "tenant_role_templates", "clients", "tenants"):
                cur.execute(f"ALTER TABLE {table} OWNER TO {owner}")
            cur.execute("ALTER FUNCTION ptt_content_e7_target_matches_connection() OWNER TO %s" % owner)
            cur.execute(f"GRANT ALL ON schema_migrations TO {owner}")
        env = os.environ.copy()
        env["PGPASSWORD"] = ""

        def run_as(path: Path, single: bool = False) -> subprocess.CompletedProcess[str]:
            cmd = [PSQL, "-h", parsed.hostname or "127.0.0.1", "-p", str(parsed.port), "-U", owner,
                   "-d", parsed.path.rsplit("/", 1)[-1], "-v", "ON_ERROR_STOP=1"]
            if single:
                cmd.append("-1")
            cmd.extend(["-f", str(path)])
            return subprocess.run(cmd, capture_output=True, text=True, env=env)

        try:
            self.assertEqual(run_as(UP).returncode, 0)
            self.assertEqual(run_as(UP, single=True).returncode, 0)
            self.service().register_connection(
                TENANT_A, "admin-a",
                {"client_id": CLIENT_A, "login_type": "unified", "access_token": PLAINTEXT},
            )
            refused = run_as(DOWN)
            self.assertNotEqual(refused.returncode, 0)
            with self.admin.cursor() as cur:
                cur.execute("DELETE FROM publish_targets")
                cur.execute("DELETE FROM meta_connections")
            self.assertEqual(run_as(DOWN).returncode, 0)
            self.assertEqual(run_as(DOWN, single=True).returncode, 0)
            self.assertEqual(run_as(UP).returncode, 0)
        finally:
            with self.admin.cursor() as cur:
                cur.execute(
                    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tableowner = %s",
                    (owner,),
                )
                for (table,) in cur.fetchall():
                    cur.execute(f"ALTER TABLE {table} OWNER TO postgres")
                cur.execute("ALTER FUNCTION ptt_content_e7_target_matches_connection() OWNER TO postgres")
                cur.execute(f"REVOKE CREATE, USAGE ON SCHEMA public FROM {owner}")
                cur.execute(f"REASSIGN OWNED BY {owner} TO postgres")
                cur.execute(f"DROP OWNED BY {owner}")
                cur.execute(f"DROP ROLE {owner}")
            _run(self.admin, UP)
