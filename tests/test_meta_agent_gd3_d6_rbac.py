"""GĐ3 D6 part A: approval roles by risk, self-approval, FR-8.10 (no DB, no network, no model)."""
from __future__ import annotations

import ast
import json
import re
import unittest
from pathlib import Path
from typing import Any

from ptt_meta.cr_approvals import (
    APPROVAL_STEPS_BY_RISK,
    FLAG,
    CrApprovalError,
    approval_risk,
    approvers_available,
    check_signer,
    cr_approval_enabled,
    filled_steps,
    missing_steps,
    role_can_sign,
    role_for_signer,
    tenant_write_readiness,
    user_roles_cur,
    write_readiness,
)
from ptt_meta.policy_params import STRICT_LEGACY_RLS_SQL

ROOT = Path(__file__).resolve().parents[1]
TS_UTIL = ROOT / "services/ptt-crm-api/src/meta-intelligence/meta-cr-approval.util.ts"
RBAC_SQL = ROOT / "docs/specs/2026-12-15-meta-agent-tenant-rbac.sql"
TENANT = "d1000000-0000-4000-8000-00000000000a"


def signer(risk: Any, roles: list[str], signatures: list[tuple[str, str]] = (), *, actor: str = "u9",
           submitted_by: str = "creator") -> str:
    return check_signer(risk=risk, actor_id=actor, submitted_by=submitted_by, actor_roles=roles, signatures=list(signatures))


class TestFlag(unittest.TestCase):
    def test_default_off(self) -> None:
        self.assertEqual(FLAG, "PTT_META_AGENT_CR_APPROVAL_ENABLED")
        self.assertFalse(cr_approval_enabled({}))
        self.assertTrue(cr_approval_enabled({FLAG: "1"}))
        self.assertFalse(cr_approval_enabled({FLAG: "0"}))


class TestMatrix(unittest.TestCase):
    def test_r2_one_signer(self) -> None:
        self.assertEqual(signer("R2", ["media_buyer"]), "media_buyer")
        self.assertEqual(signer("R2", ["approver"]), "approver")
        self.assertEqual(signer("R2", ["admin_tenant"]), "admin_tenant")
        self.assertEqual(signer("R2", ["approver", "media_buyer"]), "media_buyer")
        self.assertEqual(missing_steps("R2", [("u1", "media_buyer")]), [])

    def test_r3_media_buyer_and_approver(self) -> None:
        self.assertEqual(signer("R3", ["media_buyer"]), "media_buyer")
        self.assertEqual(signer("R3", ["approver"], [("u1", "media_buyer")]), "approver")
        with self.assertRaises(CrApprovalError) as caught:
            signer("R3", ["media_buyer"], [("u1", "media_buyer")])
        self.assertEqual(caught.exception.code, "role_not_allowed")
        with self.assertRaises(CrApprovalError):
            signer("R3", ["admin_tenant"])
        self.assertEqual(filled_steps("R3", [("u1", "media_buyer"), ("u2", "approver")]), ["u1", "u2"])

    def test_r4_approver_and_admin(self) -> None:
        self.assertEqual(signer("R4", ["approver"]), "approver")
        self.assertEqual(signer("R4", ["approver", "admin_tenant"], [("u1", "approver")]), "admin_tenant")
        with self.assertRaises(CrApprovalError) as caught:
            signer("R4", ["media_buyer"])
        self.assertEqual(caught.exception.code, "role_not_allowed")
        with self.assertRaises(CrApprovalError):
            signer("R4", ["approver"], [("u1", "approver")])
        self.assertEqual(missing_steps("R4", [("u1", "approver")]), [("admin_tenant",)])

    def test_unknown_risk_is_r4_and_max_wins(self) -> None:
        self.assertEqual(approval_risk(None, None), "R4")
        self.assertEqual(approval_risk("R2", "R4"), "R4")
        self.assertEqual(approval_risk("R3", "R1"), "R3")
        self.assertEqual(approval_risk("R2", None), "R2")
        self.assertFalse(role_can_sign(None, ["media_buyer"]))
        self.assertTrue(role_can_sign(None, ["approver"]))

    def test_signature_of_a_lower_risk_does_not_fill_a_higher_step(self) -> None:
        self.assertEqual(filled_steps("R4", [("u1", "media_buyer")]), [None, None])
        self.assertEqual(role_for_signer("R4", ["admin_tenant"], [("u1", "media_buyer")]), "admin_tenant")

    def test_self_duplicate_and_empty_actor(self) -> None:
        for risk in ("R0", "R1", "R2", "R3", "R4"):
            with self.subTest(risk=risk), self.assertRaises(CrApprovalError) as caught:
                signer(risk, ["approver", "admin_tenant", "media_buyer"], actor="creator")
            self.assertEqual(caught.exception.code, "self_approval_forbidden")
        with self.assertRaises(CrApprovalError) as caught:
            signer("R4", ["admin_tenant"], [("u9", "approver")])
        self.assertEqual(caught.exception.code, "duplicate_approval")
        with self.assertRaises(CrApprovalError):
            signer("R2", ["media_buyer"], actor="  ")

    def test_other_roles_never_sign(self) -> None:
        for role in ("account_manager", "client_viewer", "client_approver", "made_up"):
            for risk in APPROVAL_STEPS_BY_RISK:
                with self.subTest(role=role, risk=risk):
                    self.assertFalse(role_can_sign(risk, [role]))


class TestTsAndSqlTwins(unittest.TestCase):
    def ts_matrix(self) -> dict[str, list[list[str]]]:
        text = TS_UTIL.read_text(encoding="utf-8")
        body = re.search(r"CR_APPROVAL_ROLES_BY_RISK[^=]*=\s*\{(.*?)\};", text, re.S)
        assert body is not None
        out = {}
        for risk, steps in re.findall(r"(R\d):\s*(\[.*?\]\]),", body.group(1)):
            out[risk] = ast.literal_eval(steps)
        return out

    def test_ts_matrix_matches_python(self) -> None:
        python = {risk: [list(step) for step in steps] for risk, steps in APPROVAL_STEPS_BY_RISK.items()}
        self.assertEqual(self.ts_matrix(), python)
        self.assertIn("'PTT_META_AGENT_CR_APPROVAL_ENABLED'", TS_UTIL.read_text(encoding="utf-8"))

    def test_db_templates_admin_has_no_approve_cap(self) -> None:
        caps = {code: json.loads(raw) for code, raw in
                re.findall(r"\('(\w+)', '[^']*', '(\[[^']*\])'\)", RBAC_SQL.read_text(encoding="utf-8"))}
        self.assertEqual(set(caps), {"admin_tenant", "approver", "media_buyer", "account_manager", "client_viewer", "client_approver"})
        self.assertFalse(any(cap.startswith("meta_campaign_write:approve") for cap in caps["admin_tenant"]))
        self.assertIn("meta_campaign_write:approve_high", caps["approver"])
        self.assertIn("meta_campaign_write:approve", caps["media_buyer"])


class FakeCursor:
    def __init__(self, rows: list[tuple[Any, ...]]) -> None:
        self.rows = rows
        self.calls: list[tuple[str, dict[str, Any]]] = []

    def execute(self, sql: str, params: dict[str, Any]) -> None:
        self.calls.append((sql, params))

    def fetchall(self) -> list[tuple[Any, ...]]:
        return list(self.rows)


class TestRolesFromDb(unittest.TestCase):
    def test_user_roles_sets_both_gucs_and_filters_tenant(self) -> None:
        cur = FakeCursor([("approver",), ("media_buyer",)])
        self.assertEqual(user_roles_cur(cur, TENANT, "u1"), ["approver", "media_buyer"])
        self.assertEqual(cur.calls[0], (STRICT_LEGACY_RLS_SQL, {"tenant_id": TENANT}))
        sql, params = cur.calls[1]
        self.assertIn("a.tenant_id = %(tenant_id)s", sql)
        self.assertIn("a.user_ref = %(user_ref)s", sql)
        self.assertEqual(params, {"tenant_id": TENANT, "user_ref": "u1"})

    def test_tenant_write_readiness(self) -> None:
        cur = FakeCursor([("a1", "admin_tenant"), ("p1", "approver")])
        self.assertTrue(tenant_write_readiness(cur, TENANT)["write_allowed"])
        self.assertEqual(cur.calls[0][0], STRICT_LEGACY_RLS_SQL)


class TestFr810(unittest.TestCase):
    def test_readiness(self) -> None:
        self.assertEqual(write_readiness([]), {"has_admin": False, "has_approver": False, "write_allowed": False,
                                               "missing_roles": ["admin_tenant", "approver"], "admin_user_refs": []})
        only_admin = write_readiness([("a1", "admin_tenant"), ("m1", "media_buyer")])
        self.assertEqual((only_admin["write_allowed"], only_admin["missing_roles"]), (False, ["approver"]))
        ready = write_readiness([("a2", "admin_tenant"), ("a1", "admin_tenant"), ("p1", "approver")])
        self.assertEqual((ready["write_allowed"], ready["admin_user_refs"]), (True, ["a1", "a2"]))

    def test_no_valid_approver_notifies_admin(self) -> None:
        rows = [("a1", "admin_tenant"), ("p1", "approver")]
        # p1 created the CR: nobody else can take the approver step of R4.
        out = approvers_available(rows, risk="R4", submitted_by="p1")
        self.assertEqual((out["available"], out["notify_admin_tenant"], out["admin_user_refs"]), (False, True, ["a1"]))
        self.assertTrue(approvers_available(rows + [("p2", "approver")], risk="R4", submitted_by="p1")["available"])

    def test_one_person_cannot_fill_two_steps(self) -> None:
        rows = [("x", "approver"), ("x", "admin_tenant")]
        self.assertFalse(approvers_available(rows, risk="R4", submitted_by="c")["available"])
        self.assertTrue(approvers_available(rows, risk="R4", submitted_by="c", signatures=[("y", "approver")])["available"])

    def test_signed_people_do_not_count_again(self) -> None:
        rows = [("m1", "media_buyer"), ("p1", "approver")]
        out = approvers_available(rows, risk="R3", submitted_by="c", signatures=[("m1", "media_buyer")])
        self.assertEqual((out["available"], out["missing_steps"]), (True, [["approver"]]))
        self.assertFalse(approvers_available([("m1", "media_buyer")], risk="R2", submitted_by="m1")["available"])
        self.assertTrue(approvers_available([], risk="R2", submitted_by="c", signatures=[("m1", "media_buyer")])["available"])


if __name__ == "__main__":
    unittest.main()
