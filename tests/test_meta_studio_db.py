"""meta_studio_items on a temp Postgres: migration up/down/up, tenant RLS for the app role, no data loss when
the studio starts, and staff client scope end to end. Needs PTT_META_TENANT_TEST_DATABASE_URL (admin, test DB)."""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
import uuid
from pathlib import Path

import pytest

from ptt_meta import studio_api, studio_seed_test
from ptt_meta.studio_seed_test import CLIENT_A1, CLIENT_A2, TENANT_A, TENANT_B
from ptt_meta.studio_signature import sign

ADMIN_URL = os.environ.get("PTT_META_TENANT_TEST_DATABASE_URL", "")
ROOT = Path(__file__).resolve().parent.parent
UP = ROOT / "docs/specs/2026-12-19-meta-agent-gd2-studio-items.sql"
DOWN = ROOT / "docs/specs/2026-12-19-meta-agent-gd2-studio-items.down.sql"
KEY = "test-only-signing-key"

pytestmark = pytest.mark.skipif("test" not in ADMIN_URL, reason="needs a temp Postgres test database")


def admin():
    import psycopg2

    conn = psycopg2.connect(ADMIN_URL)
    conn.autocommit = True
    return conn


def scalar(conn, sql, params=None):
    with conn.cursor() as cur:
        cur.execute(sql, params or [])
        row = cur.fetchone()
        return row[0] if row else None


@pytest.fixture()
def seeded():
    app_url = studio_seed_test.prepare(ADMIN_URL)
    yield app_url
    with admin() as conn, conn.cursor() as cur:
        cur.execute(DOWN.read_text(encoding="utf-8"))


def test_migration_up_down_up_is_clean(seeded):
    conn = admin()
    try:
        with conn.cursor() as cur:
            cur.execute(DOWN.read_text(encoding="utf-8"))
            assert scalar(conn, "SELECT to_regclass('public.meta_studio_items')") is None
            assert scalar(conn, "SELECT COUNT(*) FROM schema_migrations WHERE version = 'c24-studio-items'") == 0
            cur.execute(UP.read_text(encoding="utf-8"))
            cur.execute(UP.read_text(encoding="utf-8"))
            cur.execute(DOWN.read_text(encoding="utf-8"))
            cur.execute(UP.read_text(encoding="utf-8"))
        assert scalar(conn, "SELECT data_type FROM information_schema.columns WHERE table_name = 'meta_studio_items' AND column_name = 'tenant_id'") == "uuid"
        assert scalar(conn, "SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE relname = 'meta_studio_items'") is True
        assert scalar(conn, "SELECT COUNT(*) FROM pg_policies WHERE tablename = 'meta_studio_items'") == 1
        indexes = scalar(conn, "SELECT string_agg(indexname, ',' ORDER BY indexname) FROM pg_indexes WHERE tablename = 'meta_studio_items'")
        assert "idx_meta_studio_items_tenant_screen" in indexes and "idx_meta_studio_items_tenant_client_screen" in indexes
        assert scalar(conn, "SELECT COUNT(*) FROM schema_migrations WHERE version = 'c24-studio-items'") == 1
    finally:
        conn.close()


def test_rls_keeps_each_tenant_in_its_own_rows(seeded):
    import psycopg2

    conn = psycopg2.connect(seeded)
    try:
        with conn.cursor() as cur:
            assert scalar(conn, "SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user") is False
            assert scalar(conn, "SELECT COUNT(*) FROM meta_studio_items") == 0
            cur.execute("SELECT set_config('app.tenant_id', %s, false)", (TENANT_A,))
            a_rows = scalar(conn, "SELECT COUNT(*) FROM meta_studio_items")
            assert a_rows > 0
            assert scalar(conn, "SELECT COUNT(*) FROM meta_studio_items WHERE tenant_id = %s::uuid", [TENANT_B]) == 0
            cur.execute("UPDATE meta_studio_items SET note = 'x' WHERE tenant_id = %s::uuid", (TENANT_B,))
            assert cur.rowcount == 0
            with pytest.raises(psycopg2.Error):
                cur.execute(
                    "INSERT INTO meta_studio_items (id, screen, tenant_id, title, created_by) VALUES (%s::uuid, 'kpi', %s::uuid, 'x', 'x')",
                    (str(uuid.uuid4()), TENANT_B),
                )
            conn.rollback()
            cur.execute("SELECT set_config('app.tenant_id', %s, false)", (TENANT_A,))
            with pytest.raises(psycopg2.Error):
                cur.execute("UPDATE meta_studio_items SET tenant_id = %s::uuid", (TENANT_B,))
            conn.rollback()
            with pytest.raises(psycopg2.Error):
                cur.execute("DELETE FROM meta_studio_items")
            conn.rollback()
            cur.execute("SELECT set_config('app.tenant_id', %s, false)", (TENANT_B,))
            assert scalar(conn, "SELECT COUNT(*) FROM meta_studio_items WHERE tenant_id = %s::uuid", [TENANT_A]) == 0
            assert scalar(conn, "SELECT COUNT(*) FROM meta_studio_items") == 1
    finally:
        conn.close()
    with admin() as check:
        assert scalar(check, "SELECT COUNT(*) FROM meta_studio_items WHERE tenant_id = %s::uuid AND note = 'x'", [TENANT_B]) == 0


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def test_starting_the_studio_keeps_existing_rows(seeded):
    marker = str(uuid.uuid4())
    with admin() as conn, conn.cursor() as cur:
        cur.execute(
            "INSERT INTO meta_studio_items (id, screen, tenant_id, client_id, title, created_by) VALUES (%s::uuid, 'kpi', %s::uuid, %s, 'giữ lại', 'test')",
            (marker, TENANT_A, CLIENT_A1),
        )
        before = scalar(conn, "SELECT COUNT(*) FROM meta_studio_items")
    port = free_port()
    env = {
        "PATH": os.environ.get("PATH", ""),
        "PTT_META_STUDIO_SIGNING_KEY": KEY,
        "PTT_META_STUDIO_TEST_MODE": "1",
        "PTT_META_TENANT_TEST_DATABASE_URL": seeded,
        "STUDIO_PORT": str(port),
    }
    proc = subprocess.Popen([sys.executable, "-m", "ptt_meta.studio_api"], cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1) as resp:
                    if resp.status == 200:
                        break
            except OSError:
                time.sleep(0.1)
        else:
            pytest.fail("studio did not start")
    finally:
        proc.terminate()
        proc.wait(timeout=10)
    with admin() as conn:
        assert scalar(conn, "SELECT COUNT(*) FROM meta_studio_items") == before
        assert scalar(conn, "SELECT title FROM meta_studio_items WHERE id = %s::uuid", [marker]) == "giữ lại"


@pytest.fixture()
def flask_client(seeded, monkeypatch):
    monkeypatch.setenv("PTT_META_STUDIO_SIGNING_KEY", KEY)
    monkeypatch.setenv("PTT_META_STUDIO_TEST_MODE", "1")
    monkeypatch.setenv("PTT_META_TENANT_TEST_DATABASE_URL", seeded)
    monkeypatch.delenv("PTT_META_STUDIO_TEST_SWITCHES", raising=False)
    return studio_api.create_app().test_client()


def call(client, method: str, path: str, payload=None, scope="*", actor="staff-1", caps="crm_facebook_ads:view,meta_agent:approve"):
    body = json.dumps(payload).encode() if payload is not None else b""
    stamp = str(int(time.time()))
    nonce = uuid.uuid4().hex
    headers = {
        "X-Studio-Tenant": TENANT_A,
        "X-Studio-Client": "",
        "X-Studio-Client-Scope": scope,
        "X-Studio-Actor": actor,
        "X-Studio-Caps": caps,
        "X-Studio-Kind": "staff",
        "X-Studio-Timestamp": stamp,
        "X-Studio-Nonce": nonce,
        "X-Studio-Signature": sign(KEY, method, path, body, TENANT_A, "", scope, actor, caps, "staff", stamp, nonce),
        "Content-Type": "application/json",
    }
    return client.open(path, method=method, data=body, headers=headers)


def descriptions(resp) -> set[str]:
    return {row["description"] for row in resp.get_json()["rows"]}


def test_staff_client_scope_against_the_database(flask_client):
    assert descriptions(call(flask_client, "GET", "/api/v1/meta-studio/audit")) == {"Không gắn pixel", "Thiếu UTM"}
    assert descriptions(call(flask_client, "GET", "/api/v1/meta-studio/audit", scope=CLIENT_A1)) == {"Không gắn pixel"}
    assert descriptions(call(flask_client, "GET", "/api/v1/meta-studio/audit", scope="")) == set()

    with admin() as conn:
        a2_row = scalar(conn, "SELECT id::text FROM meta_studio_items WHERE screen = 'audit' AND client_id = %s", [CLIENT_A2])
    denied = call(flask_client, "POST", f"/api/v1/meta-studio/audit/{a2_row}", {"decision": "approve"}, scope=CLIENT_A1)
    assert denied.status_code == 403
    edit = call(flask_client, "POST", "/api/v1/meta-studio/audit", {"action": "save", "id": a2_row, "fields": {"description": "sửa"}}, scope=CLIENT_A1)
    assert edit.status_code == 403
    fields = {"metric": "CPL", "target": "1", "unit": "VND", "client": "Khách A2", "campaign": "C", "client_id": CLIENT_A2}
    assert call(flask_client, "POST", "/api/v1/meta-studio/kpi", {"action": "create", "fields": fields}, scope=CLIENT_A1).status_code == 403
    assert call(flask_client, "POST", "/api/v1/meta-studio/kpi", {"action": "create", "fields": fields}, scope="").status_code == 403
    with admin() as conn:
        assert scalar(conn, "SELECT status FROM meta_studio_items WHERE id = %s::uuid", [a2_row]) == "nháp"
        assert scalar(conn, "SELECT COUNT(*) FROM meta_studio_items WHERE screen = 'kpi' AND client_id = %s", [CLIENT_A2]) == 0

    mine = {**fields, "client_id": "", "client": "Khách A1"}
    created = call(flask_client, "POST", "/api/v1/meta-studio/kpi", {"action": "create", "fields": mine}, scope=CLIENT_A1)
    assert created.status_code == 200
    with admin() as conn:
        assert scalar(conn, "SELECT client_id FROM meta_studio_items WHERE id = %s::uuid", [created.get_json()["id"]]) == CLIENT_A1
    approved = call(flask_client, "POST", f"/api/v1/meta-studio/audit/{a2_row}", {"decision": "approve"})
    assert approved.get_json()["status"] == "đã duyệt"
