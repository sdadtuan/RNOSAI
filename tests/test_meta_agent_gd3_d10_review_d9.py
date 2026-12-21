"""GĐ3 D10 part A: review D9 follow-ups (in memory). Expired DRAFT rollback CRs never leave DRAFT, the internal
budget-recommendation save path, run_verify_pass pages through every SUCCESS / PARTIAL / MONITORING CR, and the
token_vault.decrypt event at the other channels' decrypt calls. No DB, no network, no model, no real Meta call."""
from __future__ import annotations

import base64
import os
import unittest
from datetime import timedelta
from typing import Any
from unittest import mock as umock

from ptt_meta.change_requests import (
    ChangeItem,
    ChangeRequestError,
    create_change_request,
    rollback_cr_expired,
    run_policy_check,
)
from ptt_meta.cr_approvals import approve_change_request
from ptt_meta.cr_server_inputs import build_policy_action, run_policy_check_server
from ptt_meta.cr_verify import VerifyPass, all_in_states, crs_in_states, run_verify_pass
from ptt_meta.executor import execute_change_request
from tests.meta_agent_gd3_d7_support import ACT, CLIENT, TENANT, fresh
from tests.test_meta_agent_gd3_d9_review_d8 import ExpiryBase

ROTATION = "PTT_META_AGENT_TOKEN_ROTATION_ENABLED"


class ExpiredDraftBase(ExpiryBase):
    def expired_draft(self) -> tuple[str, str]:
        cr = self.monitoring()
        rb = self.request(cr).rollback_cr_id
        child = self.row(rb)
        child["status"] = "DRAFT"  # executor conflict (D7 outcome "draft")
        child.setdefault("meta_response", {})["execution"] = {"outcome": "draft"}
        self.at(self.deadline(cr))
        self.assertEqual([e.rollback_cr_id for e in self.expire()], [rb])
        self.assertTrue(rollback_cr_expired(self.row(rb)))
        return cr, rb

    def evaluations(self, cr: str) -> int:
        return sum(1 for e in self.store.evaluations if cr in e.values())


class TestExpiredDraftRollback(ExpiredDraftBase):
    def test_server_policy_check_refuses_without_transition_or_evaluation(self) -> None:
        _, rb = self.expired_draft()
        before, keys = self.evaluations(rb), self.keys(rb)
        with umock.patch("ptt_meta.change_requests.record_audit") as audit:
            with self.assertRaises(ChangeRequestError) as caught:
                run_policy_check_server(self.repo, tenant_id=TENANT, cr_id=rb, fresh_facts=fresh(), environ=self.env,
                                        now=self.clock())
        self.assertEqual(caught.exception.code, "rollback_expired")
        self.assertEqual((self.row(rb)["status"], self.evaluations(rb), self.keys(rb)), ("DRAFT", before, keys))
        self.assertEqual([c.args[0].action for c in audit.call_args_list], ["change_request.rollback_expired_refused"])
        self.assertEqual(audit.call_args.args[0].after["stage"], "create")

    def test_direct_policy_check_refuses_too(self) -> None:
        _, rb = self.expired_draft()
        row = self.row(rb)
        action = build_policy_action(row, self.items(rb))
        with self.assertRaises(ChangeRequestError) as caught:
            run_policy_check(self.repo, tenant_id=TENANT, cr_id=rb, action=action, context=fresh(), environ=self.env,
                             now=self.clock())
        self.assertEqual(caught.exception.code, "rollback_expired")
        self.assertEqual(self.row(rb)["status"], "DRAFT")

    def test_approval_and_executor_layers_refuse(self) -> None:
        _, rb = self.expired_draft()
        row = self.row(rb)
        row["status"] = "PENDING_APPROVAL"  # never reached by the flows; the layer must still hold
        with self.assertRaises(ChangeRequestError) as caught:
            approve_change_request(self.repo, tenant_id=TENANT, cr_id=rb, actor_id="p1", action={}, context=fresh(),
                                   environ=self.env, now=self.clock(), stores={"write_gate": self.gate})
        self.assertEqual(caught.exception.code, "rollback_expired")
        self.assertEqual([a for a in self.store.approvals if a["cr_id"] == rb], [])
        for status in ("SCHEDULED", "QUEUED"):
            self.row(rb)["status"] = status  # the in-memory store is restored after each refusal
            calls = len(self.mock.calls)
            with self.subTest(status=status), umock.patch("ptt_meta.change_requests.record_audit") as audit:
                with self.assertRaises(ChangeRequestError) as caught:
                    execute_change_request(self.repo, tenant_id=TENANT, cr_id=rb, gate=self.gate, fresh_facts=fresh(),
                                           environ=self.env, now=self.clock())
                self.assertEqual(caught.exception.code, "rollback_expired")
                self.assertEqual((self.row(rb)["status"], len(self.mock.calls)), (status, calls))
                self.assertEqual(audit.call_args.args[0].action, "change_request.rollback_expired_refused")

    def test_a_draft_rollback_before_its_deadline_is_not_blocked(self) -> None:
        cr = self.monitoring()
        rb = self.request(cr).rollback_cr_id
        child = self.row(rb)
        child["status"] = "DRAFT"
        child.setdefault("meta_response", {})["execution"] = {"outcome": "draft"}
        self.assertFalse(rollback_cr_expired(child))
        out = run_policy_check_server(self.repo, tenant_id=TENANT, cr_id=rb, fresh_facts=fresh(), environ=self.env,
                                      now=self.clock())
        self.assertTrue(out.replayed)  # D9 behaviour: the stored create-stage check stands

    def test_fresh_rollback_and_other_crs_are_unchanged(self) -> None:
        cr = self.monitoring()
        out = self.request(cr)
        self.assertEqual(out.status, "PENDING_APPROVAL")
        self.assertFalse(rollback_cr_expired(self.row(out.rollback_cr_id)))
        self.assertFalse(rollback_cr_expired({"source": "agent", "meta_response": {"rollback": {"expired": {"at": 1}}}}))
        self.assertFalse(rollback_cr_expired(None))
        self.assertTrue(rollback_cr_expired({"source": "rollback", "meta_response": '{"rollback": {"expired": {"a": 1}}}'}))

    def test_no_flag_needed(self) -> None:
        from ptt_meta.change_requests import refuse_expired_rollback

        row = {"id": "x", "tenant_id": TENANT, "status": "DRAFT", "source": "rollback",
               "meta_response": {"rollback": {"expired": {"at": "t", "parent_cr_id": "p"}}}}
        with umock.patch.dict(os.environ, {}, clear=False), umock.patch("ptt_meta.change_requests.record_audit"):
            for name in ("PTT_META_AGENT_L2_AUTO_ENABLED", "PTT_META_AGENT_L3_PLAYBOOKS_ENABLED"):
                os.environ.pop(name, None)
            with self.assertRaises(ChangeRequestError):
                refuse_expired_rollback(row, stage="create", actor_id=None)


class TestBudgetSavePath(unittest.TestCase):
    def test_fetch_and_publish_inside_the_tenant(self) -> None:
        from ptt_meta import budget_recommend
        from ptt_meta.recommendations import RecommendationStore
        from ptt_meta.tenant_scope import current_tenant_id

        seen: list[Any] = []

        def fake_fetch(**kw: Any) -> dict[str, Any]:
            seen.append((current_tenant_id(), kw))
            return {"ok": True}

        store = RecommendationStore()
        with umock.patch.object(budget_recommend, "fetch_budget_recommendations", fake_fetch):
            out = budget_recommend.publish_budget_recommendations_from_fetch(store, TENANT, client_id=CLIENT)
        self.assertEqual(out, {"ok": True})
        self.assertEqual(seen, [(TENANT, {"client_id": CLIENT, "window_days": 7, "store": store, "tenant_id": TENANT})])

    def test_store_and_tenant_required(self) -> None:
        from ptt_meta.budget_recommend import publish_budget_recommendations_from_fetch
        from ptt_meta.recommendations import RecommendationStore

        for store, tenant in ((None, TENANT), (RecommendationStore(), ""), (RecommendationStore(), "  ")):
            with self.subTest(tenant=tenant), self.assertRaises(ValueError):
                publish_budget_recommendations_from_fetch(store, tenant)

    def test_the_get_path_still_saves_nothing(self) -> None:
        from ptt_meta import budget_recommend

        with umock.patch.dict(os.environ, {"PTT_META_ROAS_ENABLED": "0", "PTT_META_ANOMALY_ENABLED": "0"}):
            out = budget_recommend.fetch_budget_recommendations()
        self.assertEqual(out["recommendations"], [])


class TestVerifyPassPages(ExpiryBase):
    def bulk(self, status: str, n: int) -> list[str]:
        out = []
        for i in range(n):
            cr = create_change_request(
                self.repo, tenant_id=TENANT, client_id=CLIENT, submitted_by="c1", source="agent",
                idempotency_key=f"bulk-{status}-{i}", items=[ChangeItem("adset", f"bulk-{status}-{i}", 100, 95)],
                action="decrease_budget", account_timezone="Asia/Ho_Chi_Minh", ad_account_id=ACT,
                environ={"PTT_META_AGENT_CR_CORE_ENABLED": "1"},
            ).change_request.id
            self.row(cr)["status"] = status
            out.append(cr)
        return out

    def run_pass(self, limit: int) -> tuple[list[str], list[str]]:
        written: list[str] = []
        checked: list[str] = []

        def verify(repo: Any, *, cr_id: str, **kw: Any) -> Any:
            written.append(cr_id)
            return cr_id

        def checkpoint(repo: Any, *, cr_id: str, **kw: Any) -> Any:
            checked.append(cr_id)
            return umock.Mock(rollback_candidate=False)

        with umock.patch("ptt_meta.cr_verify.verify_after_write", verify), \
                umock.patch("ptt_meta.cr_verify.run_checkpoint", checkpoint):
            run_verify_pass(self.repo, tenant_id=TENANT, mock=self.mock, environ=self.env, now=self.clock(),
                            limit=limit)
        return written, checked

    def due_last(self, crs: list[str]) -> str:
        """Only the CR last in (created_at, id) order has a checkpoint due."""
        order = [cr for _, cr in sorted((str(self.row(cr).get("created_at") or ""), cr) for cr in crs)]
        base = (self.clock() - timedelta(hours=7)).isoformat()
        future = (self.clock() + timedelta(hours=7)).isoformat()
        for cr in order:
            self.row(cr)["meta_response"] = {"verification": {"base_at": future, "checkpoints_hours": [6]}}
        self.row(order[-1])["meta_response"] = {"verification": {"base_at": base, "checkpoints_hours": [6]}}
        return order[-1]

    def test_more_than_100_with_nothing_to_do_first(self) -> None:
        written = self.bulk("SUCCESS", 105)
        monitoring = self.bulk("MONITORING", 120)
        last = self.due_last(monitoring)
        for limit in (100, 1):
            with self.subTest(limit=limit):
                seen, checked = self.run_pass(limit)
                self.assertEqual(sorted(seen), sorted(written))
                self.assertEqual(len(seen), len(set(seen)))
                self.assertEqual(checked, [last])

    def test_below_the_limit_same_as_d9(self) -> None:
        written = self.bulk("PARTIAL", 3)
        monitoring = self.bulk("MONITORING", 4)
        last = self.due_last(monitoring)
        with self.repo.unit(TENANT) as unit:
            d9_written = crs_in_states(unit, ("SUCCESS", "PARTIAL"), 100)
        seen, checked = self.run_pass(100)
        self.assertEqual(sorted(seen), sorted(d9_written))
        self.assertEqual(sorted(seen), sorted(written))
        self.assertEqual(checked, [last])

    def test_all_in_states_pages(self) -> None:
        crs = self.bulk("SUCCESS", 7)
        for page in (1, 3, 7, 100):
            with self.subTest(page=page):
                self.assertEqual(sorted(all_in_states(self.repo, TENANT, ("SUCCESS",), page)), sorted(crs))
        self.assertEqual(all_in_states(self.repo, "d7000000-0000-4000-8000-00000000000b", ("SUCCESS",), 2), [])

    def test_result_type_unchanged(self) -> None:
        out = run_verify_pass(self.repo, tenant_id=TENANT, mock=self.mock, environ=self.env, now=self.clock())
        self.assertIsInstance(out, VerifyPass)


FAKE_TOKEN = "FAKE-channel-token-0042"
FAKE_BLOB = b"\x01" * 40


class TestChannelDecryptLog(unittest.TestCase):
    def call_sites(self) -> dict[str, Any]:
        from ptt_email.esp_credentials import _resolve_api_key
        from ptt_google.token_vault import resolve_google_refresh_token
        from ptt_seo.connectors import ga4_oauth, gsc_oauth
        from ptt_zalo.token_vault import resolve_zalo_access_token, resolve_zalo_refresh_token

        acct = {"tenant_id": TENANT, "external_account_id": "acc-1", "access_token_encrypted": FAKE_BLOB}
        enc_b64 = base64.b64encode(FAKE_BLOB).decode("ascii")

        def gsc() -> Any:
            with umock.patch.object(gsc_oauth, "get_gsc_integration", lambda c: {"refresh_token_encrypted": enc_b64}):
                return gsc_oauth.resolve_gsc_refresh_token(7)

        def ga4() -> Any:
            with umock.patch.object(ga4_oauth, "get_ga4_integration", lambda c: {"refresh_token_encrypted": enc_b64}):
                return ga4_oauth.resolve_ga4_refresh_token(7)

        return {
            "zalo_access": lambda: resolve_zalo_access_token(dict(acct)),
            "zalo_refresh": lambda: resolve_zalo_refresh_token({"tenant_id": TENANT, "meta": {"refresh_token_encrypted": enc_b64}}),
            "google": lambda: resolve_google_refresh_token(dict(acct)),
            "email": lambda: _resolve_api_key({"id": "esp-1", "access_token_encrypted": FAKE_BLOB}, "sendgrid"),
            "gsc": gsc,
            "ga4": ga4,
        }

    CHANNELS = {"zalo_access": "zalo", "zalo_refresh": "zalo", "google": "google", "email": "email", "gsc": "gsc",
                "ga4": "ga4"}

    def run_site(self, name: str, *, flag: str, token: str | None, audit: Any) -> Any:
        with umock.patch.dict(os.environ, {ROTATION: flag}), \
                umock.patch("ptt_meta.token_crypto.decrypt_token", return_value=token), \
                umock.patch("ptt_meta.token_vault.record_audit", audit):
            return self.call_sites()[name]()

    def test_flag_on_one_event_per_call_with_channel(self) -> None:
        for name, channel in self.CHANNELS.items():
            audit = umock.Mock()
            with self.subTest(site=name):
                out = self.run_site(name, flag="1", token=FAKE_TOKEN, audit=audit)
                self.assertEqual(out, FAKE_TOKEN)
                self.assertEqual(audit.call_count, 1)
                event = audit.call_args.args[0]
                self.assertEqual(event.action, "token_vault.decrypt")
                self.assertEqual((event.after["channel"], event.after["result"]), (channel, "present"))
                self.assertEqual(event.after["key_id"], "legacy")
                for key in ("purpose", "process", "source"):
                    self.assertIn(key, event.after)
                self.assertNotIn(FAKE_TOKEN, repr(event))
                self.assertNotIn(repr(FAKE_BLOB), repr(event))

    def test_tenant_and_account_when_known(self) -> None:
        audit = umock.Mock()
        self.run_site("zalo_access", flag="1", token=FAKE_TOKEN, audit=audit)
        event = audit.call_args.args[0]
        self.assertEqual((event.tenant_id, event.object_ref), (TENANT, "acc-1"))
        from ptt_meta.tenant_scope import tenant_context

        audit = umock.Mock()
        with tenant_context(TENANT):
            self.run_site("gsc", flag="1", token=FAKE_TOKEN, audit=audit)
        self.assertEqual((audit.call_args.args[0].tenant_id, audit.call_args.args[0].object_ref),
                         (TENANT, "seo_customer:7"))

    def test_undecryptable_is_logged_and_behaviour_kept(self) -> None:
        for name in self.CHANNELS:
            audit = umock.Mock()
            with self.subTest(site=name):
                self.run_site(name, flag="1", token=None, audit=audit)
                self.assertEqual(audit.call_args.args[0].after["result"], "undecryptable")

    def test_flag_off_no_event(self) -> None:
        for name in self.CHANNELS:
            audit = umock.Mock()
            with self.subTest(site=name):
                self.assertEqual(self.run_site(name, flag="0", token=FAKE_TOKEN, audit=audit), FAKE_TOKEN)
                audit.assert_not_called()

    def test_a_logging_failure_never_breaks_decryption(self) -> None:
        for name in self.CHANNELS:
            with self.subTest(site=name):
                broken = umock.Mock(side_effect=RuntimeError("sink down"))
                self.assertEqual(self.run_site(name, flag="1", token=FAKE_TOKEN, audit=broken), FAKE_TOKEN)

    def test_meta_path_unchanged(self) -> None:
        from ptt_meta.token_vault import resolve_meta_access_token

        audit = umock.Mock()
        with umock.patch.dict(os.environ, {ROTATION: "0", "PTT_ENV": "test"}), \
                umock.patch("ptt_meta.token_crypto.decrypt_token", return_value=FAKE_TOKEN), \
                umock.patch("ptt_meta.token_vault.record_audit", audit):
            self.assertEqual(resolve_meta_access_token({"access_token_encrypted": FAKE_BLOB}), FAKE_TOKEN)
        audit.assert_not_called()


if __name__ == "__main__":
    unittest.main()
