"""Studio Flask only trusts identity signed by Nest; the browser's X-Tenant-Id and friends are ignored."""
from __future__ import annotations

import json
import time
import uuid

import pytest

from ptt_meta import studio_api
from ptt_meta.studio_signature import ReplayGuard, SignatureError, sign, verify

KEY = "test-only-signing-key"
VECTOR = {
    "method": "POST",
    "path": "/api/v1/meta-studio/sac/11111111-1111-4111-8111-111111111111",
    "body": '{"decision":"approve"}',
    "tenant": "aaaaaaaa-0000-4000-8000-00000000000a",
    "client": "",
    "actor": "bbbbbbbb-0000-4000-8000-00000000000b",
    "caps": "meta_agent:approve,crm_facebook_ads:view",
    "kind": "staff",
    "timestamp": "1797600000",
    "nonce": "00112233445566778899aabbccddeeff",
}
# Same value is pinned in services/ptt-crm-api/src/meta-agent/meta-studio-signature.spec.ts.
VECTOR_SIGNATURE = "de35f5a08e19409889d599e14df2079378bb30d5f534d59e32b44b1eb3842a91"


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

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


@pytest.fixture()
def studio(monkeypatch):
    log: list = []
    rows = [("id-1", "chờ duyệt", "seed", {"metric": "CPL"})]
    monkeypatch.setattr(studio_api, "_conn", lambda: FakeConn(log, rows))
    monkeypatch.setenv("PTT_META_STUDIO_SIGNING_KEY", KEY)
    monkeypatch.delenv("PTT_META_STUDIO_MAX_SKEW_SECONDS", raising=False)
    monkeypatch.delenv("PTT_META_STUDIO_TEST_SWITCHES", raising=False)
    app = studio_api.create_app()
    return app.test_client(), log


def signed(method: str, path: str, body: bytes = b"", tenant="tenant-a", client="", actor="staff-1", caps="crm_facebook_ads:view", kind="staff", at=None, key=KEY, nonce=None):
    stamp = str(int(time.time() if at is None else at))
    nonce = nonce or uuid.uuid4().hex
    return {
        "X-Studio-Tenant": tenant,
        "X-Studio-Client": client,
        "X-Studio-Actor": actor,
        "X-Studio-Caps": caps,
        "X-Studio-Kind": kind,
        "X-Studio-Timestamp": stamp,
        "X-Studio-Nonce": nonce,
        "X-Studio-Signature": sign(key, method, path, body, tenant, client, actor, caps, kind, stamp, nonce),
    }


def test_shared_vector_matches_nest_and_test_server():
    v = VECTOR
    got = sign(KEY, v["method"], v["path"], v["body"].encode(), v["tenant"], v["client"], v["actor"], v["caps"], v["kind"], v["timestamp"], v["nonce"])
    assert got == VECTOR_SIGNATURE


def test_caps_order_does_not_change_the_signature():
    v = VECTOR
    swapped = sign(KEY, v["method"], v["path"], v["body"].encode(), v["tenant"], v["client"], v["actor"], "crm_facebook_ads:view,meta_agent:approve", v["kind"], v["timestamp"], v["nonce"])
    assert swapped == VECTOR_SIGNATURE


def test_no_signature_is_refused_even_with_browser_headers(studio):
    client, log = studio
    resp = client.get("/api/v1/meta-studio/kpi", headers={"X-Tenant-Id": "tenant-a", "X-Caps": "meta_agent:approve", "X-Actor": "x", "X-Kind": "staff"})
    assert resp.status_code == 401
    assert resp.get_json() == {"error": "signature_required"}
    assert log == []


def test_wrong_key_is_refused(studio):
    client, log = studio
    resp = client.get("/api/v1/meta-studio/kpi", headers=signed("GET", "/api/v1/meta-studio/kpi", key="other-key"))
    assert resp.status_code == 401
    assert resp.get_json()["error"] == "signature_invalid"
    assert log == []


@pytest.mark.parametrize("field,value", [("X-Studio-Tenant", "tenant-b"), ("X-Studio-Caps", "crm_facebook_ads:view,meta_agent:approve"), ("X-Studio-Actor", "someone-else"), ("X-Studio-Kind", "client")])
def test_tampered_identity_is_refused(studio, field, value):
    client, log = studio
    headers = signed("GET", "/api/v1/meta-studio/kpi")
    headers[field] = value
    assert client.get("/api/v1/meta-studio/kpi", headers=headers).status_code == 401
    assert log == []


def test_tampered_body_or_path_is_refused(studio):
    client, log = studio
    path = "/api/v1/meta-studio/sac/item-1"
    headers = signed("POST", path, b'{"decision":"reject"}', caps="meta_agent:approve")
    resp = client.post(path, data=b'{"decision":"approve"}', headers={**headers, "Content-Type": "application/json"})
    assert resp.status_code == 401
    resp = client.post("/api/v1/meta-studio/brand/item-1", data=b'{"decision":"reject"}', headers={**headers, "Content-Type": "application/json"})
    assert resp.status_code == 401
    assert log == []


def test_expired_signature_is_refused(studio):
    client, log = studio
    old = time.time() - 61
    resp = client.get("/api/v1/meta-studio/kpi", headers=signed("GET", "/api/v1/meta-studio/kpi", at=old))
    assert resp.status_code == 401
    assert resp.get_json()["error"] == "signature_expired"
    future = time.time() + 61
    assert client.get("/api/v1/meta-studio/kpi", headers=signed("GET", "/api/v1/meta-studio/kpi", at=future)).status_code == 401
    assert log == []


def test_replayed_signature_is_refused(studio):
    client, _ = studio
    headers = signed("GET", "/api/v1/meta-studio/kpi")
    assert client.get("/api/v1/meta-studio/kpi", headers=headers).status_code == 200
    resp = client.get("/api/v1/meta-studio/kpi", headers=headers)
    assert resp.status_code == 401
    assert resp.get_json()["error"] == "signature_replayed"
    same_nonce = signed("GET", "/api/v1/meta-studio/kpi", actor="staff-2", nonce=headers["X-Studio-Nonce"])
    assert client.get("/api/v1/meta-studio/kpi", headers=same_nonce).status_code == 401


def test_two_identical_requests_in_the_same_second_both_pass(studio):
    client, _ = studio
    for _ in range(2):
        assert client.get("/api/v1/meta-studio/kpi", headers=signed("GET", "/api/v1/meta-studio/kpi")).status_code == 200


def test_missing_nonce_is_refused(studio):
    client, log = studio
    headers = signed("GET", "/api/v1/meta-studio/kpi")
    del headers["X-Studio-Nonce"]
    assert client.get("/api/v1/meta-studio/kpi", headers=headers).get_json() == {"error": "signature_required"}
    assert log == []


def test_no_key_configured_refuses_everything(studio, monkeypatch):
    client, log = studio
    headers = signed("GET", "/api/v1/meta-studio/kpi")
    monkeypatch.delenv("PTT_META_STUDIO_SIGNING_KEY")
    resp = client.get("/api/v1/meta-studio/kpi", headers=headers)
    assert resp.status_code == 401
    assert resp.get_json()["error"] == "studio_key_unset"
    assert log == []


def test_valid_signature_uses_the_signed_tenant_not_the_browser_header(studio):
    client, log = studio
    headers = signed("GET", "/api/v1/meta-studio/kpi", tenant="tenant-a")
    resp = client.get("/api/v1/meta-studio/kpi", headers={**headers, "X-Tenant-Id": "tenant-b", "X-Kind": "client", "X-Client-Id": "client-b1"})
    assert resp.status_code == 200
    assert resp.get_json()["rows"][0]["metric"] == "CPL"
    sql, params = log[0]
    assert params == ["kpi", "tenant-a"]
    assert "client_id" not in sql


def test_signed_client_is_filtered_by_its_own_client(studio):
    client, log = studio
    headers = signed("GET", "/api/v1/meta-studio/portal-kb", tenant="tenant-a", client="client-a1", kind="client")
    assert client.get("/api/v1/meta-studio/portal-kb", headers={**headers, "X-Client-Id": "client-a2"}).status_code == 200
    assert log[0][1] == ["portal-kb", "tenant-a", "client-a1"]


def test_decision_needs_a_signed_approve_cap(studio):
    client, log = studio
    path = "/api/v1/meta-studio/sac/item-1"
    body = json.dumps({"decision": "approve"}).encode()
    headers = signed("POST", path, body, caps="crm_facebook_ads:view")
    resp = client.post(path, data=body, headers={**headers, "Content-Type": "application/json", "X-Caps": "meta_agent:approve"})
    assert resp.status_code == 403
    assert resp.get_json() == {"error": "role_denied"}
    assert log == []


def test_no_cors_header_and_no_preflight(studio):
    client, _ = studio
    resp = client.get("/api/v1/meta-studio/kpi", headers={**signed("GET", "/api/v1/meta-studio/kpi"), "Origin": "https://evil.example"})
    assert "Access-Control-Allow-Origin" not in resp.headers
    assert client.get("/health").headers.get("Access-Control-Allow-Origin") is None
    preflight = client.options("/api/v1/meta-studio/kpi", headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "GET"})
    assert preflight.status_code == 401
    assert "Access-Control-Allow-Origin" not in preflight.headers


def test_test_switches_need_the_test_env(studio, monkeypatch):
    client, _ = studio
    resp = client.get("/api/v1/meta-studio/kpi", headers={**signed("GET", "/api/v1/meta-studio/kpi"), "X-Empty": "1", "X-Fail": "1"})
    assert resp.status_code == 200
    assert len(resp.get_json()["rows"]) == 1
    monkeypatch.setenv("PTT_META_STUDIO_TEST_SWITCHES", "1")
    assert client.get("/api/v1/meta-studio/kpi", headers={**signed("GET", "/api/v1/meta-studio/kpi", ), "X-Fail": "1"}).status_code == 500


def test_verify_refuses_newlines_and_unknown_kind():
    guard = ReplayGuard()
    stamp = str(int(time.time()))
    base = {"X-Studio-Tenant": "t", "X-Studio-Client": "", "X-Studio-Actor": "a", "X-Studio-Caps": "", "X-Studio-Kind": "robot", "X-Studio-Timestamp": stamp, "X-Studio-Nonce": "n1"}
    base["X-Studio-Signature"] = sign(KEY, "GET", "/p", b"", "t", "", "a", "", "robot", stamp, "n1")
    with pytest.raises(SignatureError) as err:
        verify(KEY, "GET", "/p", b"", base, 60, guard)
    assert err.value.code == "signature_invalid"
    bad = {**base, "X-Studio-Tenant": "t\nx"}
    with pytest.raises(SignatureError):
        verify(KEY, "GET", "/p", b"", bad, 60, ReplayGuard())


def test_listen_host_is_loopback_or_private(monkeypatch):
    monkeypatch.delenv("PTT_META_STUDIO_HOST", raising=False)
    assert studio_api.listen_host() == "127.0.0.1"
    monkeypatch.setenv("PTT_META_STUDIO_HOST", "10.0.0.5")
    assert studio_api.listen_host() == "10.0.0.5"
    for host in ["0.0.0.0", "8.8.8.8", "studio.example.com"]:
        monkeypatch.setenv("PTT_META_STUDIO_HOST", host)
        with pytest.raises(SystemExit):
            studio_api.listen_host()


def test_main_refuses_to_start_without_a_key(monkeypatch):
    monkeypatch.delenv("PTT_META_STUDIO_SIGNING_KEY", raising=False)
    with pytest.raises(SystemExit):
        studio_api.main()
