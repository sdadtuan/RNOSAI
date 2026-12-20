"""GĐ3 D11 on Postgres: A1 server-side facts for cr_api (roles from tenant_role_assignments, newest
meta_entity_snapshots, signed client scope) read as the D10 application role (LOGIN NOSUPERUSER NOBYPASSRLS).

Runs only when PTT_META_GD3_D11_TEST_DATABASE_URL points to a throwaway database whose name contains 'test' on a port
other than 5432/5433, prepared like D13/D14. Meta is MetaWriteMock / a fake transport only; no key, no token, no
network, no model.
"""
from __future__ import annotations

import json
import os
import unittest
import uuid
from datetime import timedelta
from types import SimpleNamespace
from typing import Any
from unittest import mock as umock

import tests.test_meta_agent_gd3_d10_db as d10
import tests.test_meta_agent_gd3_d13_db as d13
from ptt_meta.change_requests import ChangeItem, create_change_request
from ptt_meta.cr_api import Deps, Identity, dispatch
from ptt_meta.cr_api_facts import DECIDE_CAP, cr_api_facts, server_facts
from ptt_meta.cr_server_inputs import run_policy_check_server
from tests.test_meta_agent_gd3_d8_db import fresh

ROOT = d10.ROOT
TENANT_A, TENANT_B, CLIENT_A = d10.TENANT_A, d10.TENANT_B, d10.CLIENT_A
API_ENV = d13.API_ENV


class TestNoD11Migration(unittest.TestCase):
    def test_no_gd3_d11_sql_file(self) -> None:
        sql_files = [p.name for d in (ROOT / "docs" / "specs", ROOT / "deploy" / "sql") for p in d.glob("*.sql")]
        self.assertEqual([n for n in sql_files if "gd3-d11" in n or "gd3_d11" in n], [])


def _require_safe_url() -> str:
    url = os.environ.get("PTT_META_GD3_D11_TEST_DATABASE_URL", "").strip()
    if not url:
        raise unittest.SkipTest("PTT_META_GD3_D11_TEST_DATABASE_URL is not set")
    with umock.patch.dict(os.environ, {"PTT_META_GD3_D13_TEST_DATABASE_URL": url}):
        return d13._require_safe_url()


class _D11Case(d13._D13Case):
    @classmethod
    def setUpClass(cls) -> None:
        url = _require_safe_url()
        with umock.patch.dict(os.environ, {"PTT_META_GD3_D13_TEST_DATABASE_URL": url}):
            super().setUpClass()

    def server_deps(self, env: dict[str, str] = API_ENV) -> Deps:
        deps = self.deps(env)
        deps.facts = None
        deps.server_facts = cr_api_facts
        return deps

    def call(self, cr: str, actor: str, *, scope: Any = "*", tenant: str = TENANT_A, body: Any = None) -> tuple[int, dict]:
        who = Identity(tenant=tenant, actor=self.user(actor), kind="staff", request_id=f"d11-{uuid.uuid4().hex[:16]}",
                       client_scope=scope)
        raw = json.dumps(body if body is not None else {}).encode()
        return dispatch(self.server_deps(), who, "POST", f"/change-requests/{cr}/approve", {}, raw)

    def facts(self, row: dict[str, Any], actor: str, *, tenant: str = TENANT_A, scope: Any = "*") -> dict[str, Any]:
        with self.repo().unit(tenant) as unit:
            return server_facts(unit, row, actor=self.user(actor), client_scope=scope, now=self.clock())

    def snapshot(self, tenant: str, account: str, minutes_ago: float, client: str = CLIENT_A) -> None:
        self.exec("INSERT INTO meta_entity_snapshots (id, tenant_id, external_id, body, captured_at) "
                  "VALUES (%s, %s, %s, %s, %s)", str(uuid.uuid4()), tenant, self.key(f"snap-{uuid.uuid4().hex[:6]}"),
                  json.dumps({"client_id": client, "ad_account_id": account}),
                  self.clock() - timedelta(minutes=minutes_ago))


class TestServerFactsOnPostgres(_D11Case):
    def test_caps_from_tenant_roles_only(self) -> None:
        """No DECIDE role → no cap; a removed role loses the cap; tenant B never sees tenant A roles."""
        row = {"client_id": CLIENT_A, "external_account_id": self.key("act-caps")}
        for name in ("m1", "p1", "a1"):
            self.assertEqual(self.facts(row, name)["caps"], [DECIDE_CAP], name)
        self.assertEqual(self.facts(row, "x1")["caps"], [])
        self.assertEqual(self.facts(row, "nobody")["caps"], [])
        self.assertEqual(self.facts(row, "p1", tenant=TENANT_B)["caps"], [])
        self.assertEqual(self.facts(row, "b1", tenant=TENANT_A)["caps"], [])
        self.assertEqual(self.facts(row, "b1", tenant=TENANT_B)["caps"], [DECIDE_CAP])
        gone = self.user("gone")
        self.exec("INSERT INTO tenant_role_assignments (id, tenant_id, user_ref, role_code) VALUES (%s, %s, %s, %s)",
                  str(uuid.uuid4()), TENANT_A, gone, "media_buyer")
        self.assertEqual(self.facts(row, "gone")["caps"], [DECIDE_CAP])
        self.exec("DELETE FROM tenant_role_assignments WHERE tenant_id = %s AND user_ref = %s", TENANT_A, gone)
        self.assertEqual(self.facts(row, "gone")["caps"], [])

    def test_data_age_from_this_tenant_newest_snapshot(self) -> None:
        account = self.key("act-age")
        row = {"client_id": CLIENT_A, "external_account_id": account}
        self.assertIsNone(self.facts(row, "p1")["data_age_minutes"])
        self.snapshot(TENANT_B, account, 1)
        self.snapshot(TENANT_A, account, -5)
        self.snapshot(TENANT_A, account, 10, client="d1000000-0000-4000-8000-0000000000ff")
        self.assertIsNone(self.facts(row, "p1")["data_age_minutes"], "other tenant / future / other client ignored")
        self.snapshot(TENANT_A, account, 90)
        self.snapshot(TENANT_A, account, 30)
        self.assertAlmostEqual(self.facts(row, "p1")["data_age_minutes"], 30.0, places=3)

    def test_scope_is_the_signed_one(self) -> None:
        row = {"client_id": CLIENT_A.upper(), "external_account_id": self.key("act-scope")}
        self.assertTrue(self.facts(row, "p1", scope="*")["in_client_scope"])
        self.assertTrue(self.facts(row, "p1", scope=frozenset({CLIENT_A}))["in_client_scope"])
        self.assertFalse(self.facts(row, "p1", scope=frozenset())["in_client_scope"])
        self.assertFalse(self.facts(row, "p1", scope=frozenset({"d1000000-0000-4000-8000-0000000000ff"}))["in_client_scope"])

    def test_cr_api_facts_ignores_the_body(self) -> None:
        row = {"client_id": CLIENT_A, "external_account_id": self.key("act-body")}
        who = Identity(tenant=TENANT_A, actor=self.user("x1"), kind="staff", request_id="d11-body-0001", client_scope=frozenset())
        call = SimpleNamespace(who=who, deps=self.server_deps(), now=self.clock(), query={},
                               body={"caps": [DECIDE_CAP], "in_client_scope": True, "data_age_minutes": 0})
        self.assertEqual(cr_api_facts(call, row), {"caps": [], "in_client_scope": False, "data_age_minutes": None})


class TestApproveWithServerFactsOnPostgres(_D11Case):
    def test_agent_cr_freshness_comes_from_the_snapshot_other_facts_stay_fail_closed(self) -> None:
        """No snapshot → E_STALE_DATA; a fresh snapshot clears it, but learning / velocity have no server source yet,
        so an agent CR is still denied (fail closed) and stays PENDING_APPROVAL."""
        acct = self.key("act-a1")
        cr = self.pending(acct, "d11-fresh")
        status, body = self.call(cr, "p1")
        self.assertEqual((status, body["error"], body["decision_code"]),
                         (409, "approval_blocked_by_policy", "DENY(E_STALE_DATA)"), body)
        self.snapshot(TENANT_A, acct, 5)
        status, body = self.call(cr, "p1")
        self.assertEqual((status, body["error"]), (409, "approval_blocked_by_policy"), body)
        self.assertNotIn("E_STALE_DATA", body["reason_codes"])
        self.assertIn("E_LEARNING", body["reason_codes"])
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")

    def test_human_r2_approves_with_server_facts(self) -> None:
        acct, oid = self.key("act-h1"), self.oid("d11-human")
        self.mock.seed(oid, acct, daily_budget=100)
        cr = create_change_request(
            self.repo(), tenant_id=TENANT_A, client_id=CLIENT_A, submitted_by=self.user("c1"), source="human",
            idempotency_key=self.key("d11-human"), items=[ChangeItem("adset", oid, 100, 95)],
            action="decrease_budget", account_timezone=d10.HCM, ad_account_id=acct, currency="VND", environ=d10.CR_ONLY,
        ).change_request.id
        run_policy_check_server(self.repo(), tenant_id=TENANT_A, cr_id=cr, fresh_facts=fresh(), stores=self.stores(),
                                environ=d10.ENV, now=self.clock())
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")
        self.assertEqual(self.call(cr, "x1"), (403, {"error": "role_forbidden"}))
        status, body = self.call(cr, "m1", scope=frozenset({CLIENT_A}))
        self.assertEqual(status, 200, body)
        self.assertIn(self.status(cr), {"APPROVED", "SCHEDULED", "ON_HOLD"})
        self.assertNotEqual(self.status(cr), "PENDING_APPROVAL")

    def test_denials_change_nothing(self) -> None:
        acct = self.key("act-a1")
        cr = self.pending(acct, "d11-deny")
        self.snapshot(TENANT_A, acct, 5)
        before = self.write_counts()
        self.assertEqual(self.call(cr, "x1"), (403, {"error": "role_forbidden"}))
        self.assertEqual(self.call(cr, "p1", scope=frozenset())[0], 403)
        self.assertEqual(self.call(cr, "b1", tenant=TENANT_B)[0], 404)
        self.assertEqual(self.call(cr, "p1", body={"caps": [DECIDE_CAP]})[0], 400)
        self.assertEqual(self.write_counts(), before)
        self.assertEqual(self.status(cr), "PENDING_APPROVAL")
