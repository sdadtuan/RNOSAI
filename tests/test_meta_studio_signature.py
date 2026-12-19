"""Studio Flask only trusts identity signed by Nest; the browser's X-Tenant-Id and friends are ignored."""
from __future__ import annotations

import json
import time
import uuid

import pytest

from ptt_meta import studio_api, studio_seed_test
from ptt_meta.studio_signature import ReplayGuard, SignatureError, sign, verify
from ptt_meta.studio_test_db import assert_test_database_url

KEY = "test-only-signing-key"
TENANT_A = "00000000-0000-4000-8000-00000000000a"
TENANT_B = "00000000-0000-4000-8000-00000000000b"
CLIENT_A1 = "a1c10000-0000-4000-8000-0000000000a1"
CLIENT_A2 = "a2c20000-0000-4000-8000-0000000000a2"
ITEM = "11111111-1111-4111-8111-111111111111"
VECTOR = {
    "method": "POST",
    "path": "/api/v1/meta-studio/sac/11111111-1111-4111-8111-111111111111",
    "body": '{"decision":"approve"}',
    "tenant": "aaaaaaaa-0000-4000-8000-00000000000a",
    "client": "",
    "client_scope": "cccccccc-0000-4000-8000-0000000000c2,cccccccc-0000-4000-8000-0000000000c1",
    "actor": "bbbbbbbb-0000-4000-8000-00000000000b",
    "caps": "meta_agent:approve,crm_facebook_ads:view",
    "kind": "staff",
    "timestamp": "1797600000",
    "nonce": "00112233445566778899aabbccddeeff",
}
# Same value is pinned in services/ptt-crm-api/src/meta-agent/meta-studio-signature.spec.ts.
VECTOR_SIGNATURE = "8d2f0143a72fef8de504359c659ad9279c7d7da314074284db98e0e7939b87cb"


class FakeCursor:
    def __init__(self, log: list, rows: list):
        self.log = log
        self.rows = rows

    def execute(self, sql, params=None):
        self.log.append((" ".join(sql.split()), list(params or [])))

    def fetchall(self):
        return self.rows

    def fetchone(self):
        return self.rows[0] if self.rows else None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class FakeConn:
    def __init__(self, log: list, rows: list):
        self.log = log
        self.rows = rows

    def cursor(self):
        return FakeCursor(self.log, self.rows)

    def close(self):
        self.log.append(("close", []))

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.log.append(("commit" if exc[0] is None else "rollback", []))
        return False


class Studio:
    def __init__(self, client, log: list, rows: list):
        self.client = client
        self.log = log
        self.rows = rows

    def sql(self) -> list:
        """Statements after the tenant setting, without commit/close markers."""
        return [entry for entry in self.log if entry[0] not in {"commit", "rollback", "close"} and "set_config" not in entry[0]]


@pytest.fixture()
def studio(monkeypatch):
    log: list = []
    rows: list = [("id-1", "chờ duyệt", "seed", {"metric": "CPL"})]
    monkeypatch.setattr(studio_api, "_conn", lambda: FakeConn(log, rows))
    monkeypatch.setenv("PTT_META_STUDIO_SIGNING_KEY", KEY)
    monkeypatch.delenv("PTT_META_STUDIO_MAX_SKEW_SECONDS", raising=False)
    monkeypatch.delenv("PTT_META_STUDIO_TEST_SWITCHES", raising=False)
    return Studio(studio_api.create_app().test_client(), log, rows)


def signed(
    method: str,
    path: str,
    body: bytes = b"",
    tenant=TENANT_A,
    client="",
    client_scope="*",
    actor="staff-1",
    caps="crm_facebook_ads:view",
    kind="staff",
    at=None,
    key=KEY,
    nonce=None,
):
    stamp = str(int(time.time() if at is None else at))
    nonce = nonce or uuid.uuid4().hex
    return {
        "X-Studio-Tenant": tenant,
        "X-Studio-Client": client,
        "X-Studio-Client-Scope": client_scope,
        "X-Studio-Actor": actor,
        "X-Studio-Caps": caps,
        "X-Studio-Kind": kind,
        "X-Studio-Timestamp": stamp,
        "X-Studio-Nonce": nonce,
        "X-Studio-Signature": sign(key, method, path, body, tenant, client, client_scope, actor, caps, kind, stamp, nonce),
    }


def post(studio: Studio, path: str, payload: dict, **identity):
    body = json.dumps(payload).encode()
    return studio.client.post(path, data=body, headers={**signed("POST", path, body, **identity), "Content-Type": "application/json"})


def vector_signature(**overrides) -> str:
    v = {**VECTOR, **overrides}
    return sign(KEY, v["method"], v["path"], v["body"].encode(), v["tenant"], v["client"], v["client_scope"], v["actor"], v["caps"], v["kind"], v["timestamp"], v["nonce"])


def test_shared_vector_matches_nest_and_test_server():
    assert vector_signature() == VECTOR_SIGNATURE


def test_caps_and_client_scope_order_do_not_change_the_signature():
    assert vector_signature(caps="crm_facebook_ads:view,meta_agent:approve") == VECTOR_SIGNATURE
    assert vector_signature(client_scope="cccccccc-0000-4000-8000-0000000000c1,cccccccc-0000-4000-8000-0000000000c2") == VECTOR_SIGNATURE


def test_client_scope_is_part_of_the_signature():
    assert vector_signature(client_scope="*") != VECTOR_SIGNATURE
    assert vector_signature(client_scope="") != VECTOR_SIGNATURE
    assert vector_signature(client_scope="cccccccc-0000-4000-8000-0000000000c1") != VECTOR_SIGNATURE
    with pytest.raises(SignatureError):
        vector_signature(client_scope="*,cccccccc-0000-4000-8000-0000000000c1")


def test_no_signature_is_refused_even_with_browser_headers(studio):
    resp = studio.client.get("/api/v1/meta-studio/kpi", headers={"X-Tenant-Id": TENANT_A, "X-Caps": "meta_agent:approve", "X-Actor": "x", "X-Kind": "staff"})
    assert resp.status_code == 401
    assert resp.get_json() == {"error": "signature_required"}
    assert studio.log == []


def test_wrong_key_is_refused(studio):
    resp = studio.client.get("/api/v1/meta-studio/kpi", headers=signed("GET", "/api/v1/meta-studio/kpi", key="other-key"))
    assert resp.status_code == 401
    assert resp.get_json()["error"] == "signature_invalid"
    assert studio.log == []


@pytest.mark.parametrize(
    "field,value",
    [
        ("X-Studio-Tenant", TENANT_B),
        ("X-Studio-Caps", "crm_facebook_ads:view,meta_agent:approve"),
        ("X-Studio-Actor", "someone-else"),
        ("X-Studio-Kind", "client"),
        ("X-Studio-Client-Scope", CLIENT_A1),
    ],
)
def test_tampered_identity_is_refused(studio, field, value):
    headers = signed("GET", "/api/v1/meta-studio/kpi")
    headers[field] = value
    assert studio.client.get("/api/v1/meta-studio/kpi", headers=headers).status_code == 401
    assert studio.log == []


def test_widening_a_signed_client_scope_is_refused(studio):
    headers = signed("GET", "/api/v1/meta-studio/kpi", client_scope=CLIENT_A1)
    headers["X-Studio-Client-Scope"] = "*"
    assert studio.client.get("/api/v1/meta-studio/kpi", headers=headers).status_code == 401
    headers = signed("GET", "/api/v1/meta-studio/kpi", client_scope=CLIENT_A1)
    headers["X-Studio-Client-Scope"] = f"{CLIENT_A1},{CLIENT_A2}"
    assert studio.client.get("/api/v1/meta-studio/kpi", headers=headers).status_code == 401
    assert studio.log == []


def test_tampered_body_or_path_is_refused(studio):
    path = f"/api/v1/meta-studio/sac/{ITEM}"
    headers = signed("POST", path, b'{"decision":"reject"}', caps="meta_agent:approve")
    resp = studio.client.post(path, data=b'{"decision":"approve"}', headers={**headers, "Content-Type": "application/json"})
    assert resp.status_code == 401
    resp = studio.client.post(f"/api/v1/meta-studio/brand/{ITEM}", data=b'{"decision":"reject"}', headers={**headers, "Content-Type": "application/json"})
    assert resp.status_code == 401
    assert studio.log == []


def test_expired_signature_is_refused(studio):
    old = time.time() - 61
    resp = studio.client.get("/api/v1/meta-studio/kpi", headers=signed("GET", "/api/v1/meta-studio/kpi", at=old))
    assert resp.status_code == 401
    assert resp.get_json()["error"] == "signature_expired"
    future = time.time() + 61
    assert studio.client.get("/api/v1/meta-studio/kpi", headers=signed("GET", "/api/v1/meta-studio/kpi", at=future)).status_code == 401
    assert studio.log == []


def test_replayed_signature_is_refused(studio):
    headers = signed("GET", "/api/v1/meta-studio/kpi")
    assert studio.client.get("/api/v1/meta-studio/kpi", headers=headers).status_code == 200
    resp = studio.client.get("/api/v1/meta-studio/kpi", headers=headers)
    assert resp.status_code == 401
    assert resp.get_json()["error"] == "signature_replayed"
    same_nonce = signed("GET", "/api/v1/meta-studio/kpi", actor="staff-2", nonce=headers["X-Studio-Nonce"])
    assert studio.client.get("/api/v1/meta-studio/kpi", headers=same_nonce).status_code == 401


def test_two_identical_requests_in_the_same_second_both_pass(studio):
    for _ in range(2):
        assert studio.client.get("/api/v1/meta-studio/kpi", headers=signed("GET", "/api/v1/meta-studio/kpi")).status_code == 200


def test_missing_nonce_is_refused(studio):
    headers = signed("GET", "/api/v1/meta-studio/kpi")
    del headers["X-Studio-Nonce"]
    assert studio.client.get("/api/v1/meta-studio/kpi", headers=headers).get_json() == {"error": "signature_required"}
    assert studio.log == []


def test_no_key_configured_refuses_everything(studio, monkeypatch):
    headers = signed("GET", "/api/v1/meta-studio/kpi")
    monkeypatch.delenv("PTT_META_STUDIO_SIGNING_KEY")
    resp = studio.client.get("/api/v1/meta-studio/kpi", headers=headers)
    assert resp.status_code == 401
    assert resp.get_json()["error"] == "studio_key_unset"
    monkeypatch.setenv("PTT_META_STUDIO_SIGNING_KEY", "   \n")
    assert studio.client.get("/api/v1/meta-studio/kpi", headers=signed("GET", "/api/v1/meta-studio/kpi")).get_json()["error"] == "studio_key_unset"
    assert studio.log == []


def test_signing_key_is_trimmed_like_nest(studio, monkeypatch):
    monkeypatch.setenv("PTT_META_STUDIO_SIGNING_KEY", f"  {KEY}\n")
    assert studio.client.get("/api/v1/meta-studio/kpi", headers=signed("GET", "/api/v1/meta-studio/kpi")).status_code == 200
    assert studio.client.get("/api/v1/meta-studio/kpi", headers=signed("GET", "/api/v1/meta-studio/kpi", key=f" {KEY} ")).status_code == 200


def test_every_request_is_one_transaction_scoped_to_the_signed_tenant(studio):
    headers = signed("GET", "/api/v1/meta-studio/kpi", tenant=TENANT_A)
    resp = studio.client.get("/api/v1/meta-studio/kpi", headers={**headers, "X-Tenant-Id": TENANT_B, "X-Kind": "client", "X-Client-Id": "c"})
    assert resp.status_code == 200
    assert resp.get_json()["rows"][0]["metric"] == "CPL"
    first_sql, first_params = studio.log[0]
    assert "set_config('app.tenant_id', %s, true)" in first_sql
    assert first_params == [TENANT_A]
    sql, params = studio.sql()[0]
    assert params == ["kpi", TENANT_A]
    assert "client_id" not in sql
    assert studio.log[-2:] == [("commit", []), ("close", [])]


def test_tenant_that_is_not_a_uuid_is_refused(studio):
    resp = studio.client.get("/api/v1/meta-studio/kpi", headers=signed("GET", "/api/v1/meta-studio/kpi", tenant="tenant-a"))
    assert resp.status_code == 403
    assert resp.get_json()["error"] == "tenant_invalid"
    assert studio.log == []


def test_signed_portal_client_is_filtered_by_its_own_client(studio):
    headers = signed("GET", "/api/v1/meta-studio/portal-kb", client=CLIENT_A1, client_scope=CLIENT_A1, kind="client")
    assert studio.client.get("/api/v1/meta-studio/portal-kb", headers={**headers, "X-Client-Id": CLIENT_A2}).status_code == 200
    assert studio.sql()[0][1] == ["portal-kb", TENANT_A, CLIENT_A1]


def test_scoped_staff_only_lists_their_clients(studio):
    headers = signed("GET", "/api/v1/meta-studio/audit", client_scope=f"{CLIENT_A2},{CLIENT_A1}")
    assert studio.client.get("/api/v1/meta-studio/audit", headers=headers).status_code == 200
    sql, params = studio.sql()[0]
    assert "client_id = ANY(%s)" in sql
    assert params == ["audit", TENANT_A, [CLIENT_A1, CLIENT_A2]]


def test_staff_without_clients_lists_nothing(studio):
    assert studio.client.get("/api/v1/meta-studio/audit", headers=signed("GET", "/api/v1/meta-studio/audit", client_scope="")).status_code == 200
    sql, params = studio.sql()[0]
    assert "client_id = ANY(%s)" in sql
    assert params == ["audit", TENANT_A, []]


KPI = {"metric": "CPL", "target": "1", "unit": "VND", "client": "Khách", "campaign": "C"}


def test_create_uses_the_only_client_of_a_scoped_staff(studio):
    resp = post(studio, "/api/v1/meta-studio/kpi", {"action": "create", "fields": KPI}, client_scope=CLIENT_A1)
    assert resp.status_code == 200
    params = studio.sql()[0][1]
    assert params[2:4] == [TENANT_A, CLIENT_A1]


def test_create_needs_a_client_when_staff_has_several(studio):
    resp = post(studio, "/api/v1/meta-studio/kpi", {"action": "create", "fields": KPI}, client_scope=f"{CLIENT_A1},{CLIENT_A2}")
    assert resp.status_code == 400
    assert resp.get_json()["error"] == "client_required"
    assert "chọn khách" in resp.get_json()["message"]
    ok = post(studio, "/api/v1/meta-studio/kpi", {"action": "create", "fields": {**KPI, "client_id": CLIENT_A2}}, client_scope=f"{CLIENT_A1},{CLIENT_A2}")
    assert ok.status_code == 200
    assert studio.sql()[0][1][3] == CLIENT_A2


def test_create_is_refused_without_clients_or_outside_the_scope(studio):
    none = post(studio, "/api/v1/meta-studio/kpi", {"action": "create", "fields": KPI}, client_scope="")
    assert none.status_code == 403
    assert none.get_json()["error"] == "no_client_scope"
    outside = post(studio, "/api/v1/meta-studio/kpi", {"action": "create", "fields": {**KPI, "client_id": CLIENT_A2}}, client_scope=CLIENT_A1)
    assert outside.status_code == 403
    assert outside.get_json()["error"] == "client_scope_denied"
    assert studio.sql() == []


def test_tenant_wide_staff_create_without_client_is_a_tenant_row(studio):
    resp = post(studio, "/api/v1/meta-studio/kpi", {"action": "create", "fields": KPI})
    assert resp.status_code == 200
    params = studio.sql()[0][1]
    assert params[2:4] == [TENANT_A, ""]
    assert "client-a1" not in json.dumps(params)


def test_update_and_decide_outside_the_staff_scope_are_refused(studio):
    studio.rows[:] = [({"zalo_consent": "bật"}, CLIENT_A2)]
    resp = post(studio, "/api/v1/meta-studio/notify", {"action": "toggle", "id": ITEM}, client_scope=CLIENT_A1)
    assert resp.status_code == 403
    assert resp.get_json()["error"] == "client_scope_denied"
    studio.rows[:] = [("someone", CLIENT_A2, {}, "chờ duyệt")]
    decided = post(studio, f"/api/v1/meta-studio/sac/{ITEM}", {"decision": "approve"}, client_scope=CLIENT_A1, caps="meta_agent:approve")
    assert decided.status_code == 403
    assert not [entry for entry in studio.sql() if entry[0].startswith("UPDATE")]


def test_decide_inside_the_staff_scope_works(studio):
    studio.rows[:] = [("someone", CLIENT_A1, {}, "chờ duyệt")]
    resp = post(studio, f"/api/v1/meta-studio/sac/{ITEM}", {"decision": "approve"}, client_scope=CLIENT_A1, caps="meta_agent:approve")
    assert resp.status_code == 200
    assert resp.get_json()["status"] == "đã duyệt"
    select, update = studio.sql()
    assert "tenant_id = %s::uuid" in select[0]
    assert update[0].startswith("UPDATE meta_studio_items SET status")


def test_portal_client_never_learns_about_another_client_row(studio):
    studio.rows[:] = [("someone", CLIENT_A2, {}, "chờ duyệt")]
    resp = post(studio, f"/api/v1/meta-studio/portal-kb/{ITEM}", {"decision": "approve"}, client=CLIENT_A1, client_scope=CLIENT_A1, kind="client", caps="kb_source:approve")
    assert resp.status_code == 404


def test_decision_needs_a_signed_approve_cap(studio):
    path = f"/api/v1/meta-studio/sac/{ITEM}"
    body = json.dumps({"decision": "approve"}).encode()
    headers = signed("POST", path, body, caps="crm_facebook_ads:view")
    resp = studio.client.post(path, data=body, headers={**headers, "Content-Type": "application/json", "X-Caps": "meta_agent:approve"})
    assert resp.status_code == 403
    assert resp.get_json() == {"error": "role_denied"}
    assert studio.log == []


def test_no_cors_header_and_no_preflight(studio):
    resp = studio.client.get("/api/v1/meta-studio/kpi", headers={**signed("GET", "/api/v1/meta-studio/kpi"), "Origin": "https://evil.example"})
    assert "Access-Control-Allow-Origin" not in resp.headers
    assert studio.client.get("/health").headers.get("Access-Control-Allow-Origin") is None
    preflight = studio.client.options("/api/v1/meta-studio/kpi", headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "GET"})
    assert preflight.status_code == 401
    assert "Access-Control-Allow-Origin" not in preflight.headers


def test_test_switches_need_the_test_env(studio, monkeypatch):
    resp = studio.client.get("/api/v1/meta-studio/kpi", headers={**signed("GET", "/api/v1/meta-studio/kpi"), "X-Empty": "1", "X-Fail": "1"})
    assert resp.status_code == 200
    assert len(resp.get_json()["rows"]) == 1
    monkeypatch.setenv("PTT_META_STUDIO_TEST_SWITCHES", "1")
    assert studio.client.get("/api/v1/meta-studio/kpi", headers={**signed("GET", "/api/v1/meta-studio/kpi"), "X-Fail": "1"}).status_code == 500


def test_verify_refuses_newlines_and_unknown_kind():
    stamp = str(int(time.time()))
    base = {
        "X-Studio-Tenant": "t",
        "X-Studio-Client": "",
        "X-Studio-Client-Scope": "*",
        "X-Studio-Actor": "a",
        "X-Studio-Caps": "",
        "X-Studio-Kind": "robot",
        "X-Studio-Timestamp": stamp,
        "X-Studio-Nonce": "n1",
    }
    base["X-Studio-Signature"] = sign(KEY, "GET", "/p", b"", "t", "", "*", "a", "", "robot", stamp, "n1")
    with pytest.raises(SignatureError) as err:
        verify(KEY, "GET", "/p", b"", base, 60, ReplayGuard())
    assert err.value.code == "signature_invalid"
    with pytest.raises(SignatureError):
        verify(KEY, "GET", "/p", b"", {**base, "X-Studio-Tenant": "t\nx"}, 60, ReplayGuard())


def test_listen_host_is_loopback_or_private_never_link_local(monkeypatch):
    monkeypatch.delenv("PTT_META_STUDIO_HOST", raising=False)
    assert studio_api.listen_host() == "127.0.0.1"
    monkeypatch.setenv("PTT_META_STUDIO_HOST", "10.0.0.5")
    assert studio_api.listen_host() == "10.0.0.5"
    for host in ["0.0.0.0", "::", "8.8.8.8", "studio.example.com", "169.254.169.254", "169.254.1.1", "fe80::1"]:
        monkeypatch.setenv("PTT_META_STUDIO_HOST", host)
        with pytest.raises(SystemExit):
            studio_api.listen_host()


def test_main_refuses_to_start_without_a_key(monkeypatch):
    for value in (None, "   "):
        if value is None:
            monkeypatch.delenv("PTT_META_STUDIO_SIGNING_KEY", raising=False)
        else:
            monkeypatch.setenv("PTT_META_STUDIO_SIGNING_KEY", value)
        with pytest.raises(SystemExit):
            studio_api.main()


def test_main_serves_without_seed_ddl_or_delete(monkeypatch):
    calls: list = []
    monkeypatch.setenv("PTT_META_STUDIO_SIGNING_KEY", KEY)
    monkeypatch.delenv("PTT_META_STUDIO_TEST_MODE", raising=False)
    monkeypatch.setenv("PTT_META_STUDIO_DATABASE_URL", "postgresql://app@db.internal:5432/rnosai")
    monkeypatch.delenv("PTT_META_STUDIO_HOST", raising=False)
    monkeypatch.setattr(studio_api, "_conn", lambda: calls.append("connect"))

    class FakeApp:
        def run(self, **kwargs):
            calls.append(("run", kwargs))

    monkeypatch.setattr(studio_api, "create_app", lambda: FakeApp())
    studio_api.main()
    assert calls == [("run", {"host": "127.0.0.1", "port": 5055})]
    assert not hasattr(studio_api, "seed")
    assert not hasattr(studio_api, "ensure_schema")


def test_database_url_production_and_test_mode(monkeypatch):
    monkeypatch.delenv("PTT_META_STUDIO_TEST_MODE", raising=False)
    monkeypatch.setenv("DATABASE_URL", "postgresql://app@db:5432/rnosai")
    monkeypatch.delenv("PTT_META_STUDIO_DATABASE_URL", raising=False)
    assert studio_api.database_url() == "postgresql://app@db:5432/rnosai"
    monkeypatch.setenv("PTT_META_STUDIO_DATABASE_URL", "postgresql://studio@db:5432/rnosai")
    assert studio_api.database_url() == "postgresql://studio@db:5432/rnosai"

    monkeypatch.setenv("PTT_META_STUDIO_TEST_MODE", "1")
    monkeypatch.delenv("PTT_META_TENANT_TEST_DATABASE_URL", raising=False)
    with pytest.raises(RuntimeError):
        studio_api.database_url()
    monkeypatch.setenv("PTT_META_TENANT_TEST_DATABASE_URL", "postgresql://postgres@127.0.0.1:5432/rnosai_test")
    with pytest.raises(RuntimeError):
        studio_api.database_url()
    monkeypatch.setenv("PTT_META_TENANT_TEST_DATABASE_URL", "postgresql://postgres@127.0.0.1:55444/rnosai_c24_test")
    assert studio_api.database_url().endswith(":55444/rnosai_c24_test")


@pytest.mark.parametrize(
    "url",
    [
        "postgresql://postgres@127.0.0.1:5432/rnosai_test",
        "postgresql://postgres@127.0.0.1:5433/rnosai_test",
        "postgresql://postgres@127.0.0.1/rnosai_test",
        "postgresql://postgres@127.0.0.1:55444/rnosai",
        "mysql://root@127.0.0.1:55444/rnosai_test",
        "",
    ],
)
def test_test_database_guard_refuses_anything_but_a_temp_test_db(url):
    with pytest.raises(RuntimeError):
        assert_test_database_url(url)


def test_seed_refuses_an_unsafe_url_before_connecting(monkeypatch):
    import psycopg2

    monkeypatch.setattr(psycopg2, "connect", lambda *a, **k: pytest.fail("must not connect"))
    with pytest.raises(RuntimeError):
        studio_seed_test.prepare("postgresql://postgres@127.0.0.1:5432/rnosai")
    assert studio_seed_test.app_database_url("postgresql://postgres@127.0.0.1:55444/rnosai_c24_test") == (
        "postgresql://meta_studio_app_test@127.0.0.1:55444/rnosai_c24_test"
    )
