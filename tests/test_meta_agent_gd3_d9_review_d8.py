"""GĐ3 D9 part A: review D8 follow-ups (in memory). request_rollback race, deadline of rollback suggestions and of
rollback CRs stuck in DRAFT, snapshot budget lookup in publish_budget_source, monitoring.* policy defaults.
No DB, no network, no model, no real Meta call."""
from __future__ import annotations

import json
import unittest
from datetime import timedelta
from pathlib import Path
from typing import Any
from unittest import mock as umock

from ptt_meta import cr_rollback
from ptt_meta.change_requests import ChangeRequestError
from ptt_meta.cr_rollback import PROPOSAL_GRACE_HOURS, expire_rollback_proposals, request_rollback
from ptt_meta.cr_verify import (
    AUTO_ROLLBACK_RULES,
    CHECKPOINTS_HOURS,
    MAX_AUTO_ROLLBACKS_PER_OBJECT_HOURS,
    MONITORING_WINDOW_HOURS,
    auto_rollback_rules,
    checkpoints_hours,
    max_auto_rollbacks_hours,
    monitoring_windows,
    rule_from_spec,
    window_hours,
)
from ptt_meta.policy_params import GD3_POLICY_DEFAULTS, POLICY_DEFAULTS, default_resolved_policy, policy_param
from ptt_meta.recommendations import RecommendationStore, publish_budget_source, snapshot_budget_lookup
from tests.meta_agent_gd3_d7_support import TENANT, fresh
from tests.test_meta_agent_gd3_d8_rollback import RollbackBase
from tests.test_meta_agent_gd3_d8_verify import worse

REPO = Path(__file__).resolve().parents[1]
REC_FLAG = "PTT_META_AGENT_RECOMMENDATIONS_ENABLED"


class TestRequestRollbackRace(RollbackBase):
    def test_second_worker_gets_status_conflict_after_creating_and_replays(self) -> None:
        cr = self.monitoring()
        real = cr_rollback.run_policy_check_server

        def first_worker_won(repo: Any, **kw: Any) -> Any:
            real(repo, **kw)  # the other worker moves the rollback CR out of DRAFT first
            raise ChangeRequestError("status_conflict", "CR is PENDING_APPROVAL, not DRAFT")

        with umock.patch.object(cr_rollback, "run_policy_check_server", first_worker_won):
            out = self.request(cr)
        rb = out.rollback_cr_id
        self.assertEqual((out.outcome, out.status), ("replayed", "PENDING_APPROVAL"))
        self.assertEqual(self.row(rb)["parent_cr_id"], cr)
        self.assertEqual(sum(r.get("source") == "rollback" for r in self.store.rows.values()), 1)
        self.assertEqual(sum(rb in e.values() for e in self.store.evaluations), 1)
        self.assertEqual(self.holders(), [rb])

    def test_conflict_while_still_draft_is_raised(self) -> None:
        cr = self.monitoring()

        def conflict(repo: Any, **kw: Any) -> Any:
            raise ChangeRequestError("status_conflict", "racing")

        with umock.patch.object(cr_rollback, "run_policy_check_server", conflict):
            with self.assertRaises(ChangeRequestError) as caught:
                self.request(cr)
        self.assertEqual(caught.exception.code, "status_conflict")

    def test_other_errors_are_never_swallowed(self) -> None:
        cr = self.monitoring()

        def broken(repo: Any, **kw: Any) -> Any:
            real = cr_rollback.ChangeRequestError("policy_unavailable", "x")
            raise real

        with umock.patch.object(cr_rollback, "run_policy_check_server", broken):
            with self.assertRaises(ChangeRequestError) as caught:
                self.request(cr)
        self.assertEqual(caught.exception.code, "policy_unavailable")

    def test_signature_and_key_unchanged(self) -> None:
        cr = self.monitoring()
        rb = request_rollback(self.repo, tenant_id=TENANT, cr_id=cr, actor_id="c1", reason="r", trigger="manual",
                              reader=None, mock=self.mock, fresh_facts=fresh(), stores=None, environ=self.env,
                              now=self.clock(), audit_sink=None).rollback_cr_id
        self.assertEqual(self.row(rb)["idempotency_key"], f"rollback:{cr}:1")


class ExpiryBase(RollbackBase):
    def suggested(self) -> str:
        """A human-approved budget change worsened at 6 h: rollback suggested, CR stays MONITORING."""
        cr = self.monitoring(source="human")
        self.clock.advance(hours=6)
        self.verify_pass(worse())
        self.assertEqual(self.row(cr)["status"], "MONITORING")
        self.assertIn("rollback_suggested", self.row(cr)["meta_response"]["verification"])
        return cr

    def verify_pass(self, metrics: Any = None) -> Any:
        from ptt_meta.cr_verify import run_verify_pass

        return run_verify_pass(self.repo, tenant_id=TENANT, mock=self.mock, metrics=lambda row, h: metrics,
                               fresh_facts=fresh(), environ=self.env, now=self.clock())

    def at(self, moment: Any) -> None:
        self.clock.now = moment

    def expire(self) -> Any:
        return expire_rollback_proposals(self.repo, tenant_id=TENANT, environ=self.env, now=self.clock())

    def deadline(self, cr: str) -> Any:
        executed = self.row(cr)["executed_at"]
        return executed + timedelta(hours=24 + PROPOSAL_GRACE_HOURS)  # budget_change window 24 h


class TestSuggestionDeadline(ExpiryBase):
    def test_before_the_deadline_the_cr_keeps_monitoring_and_its_lock(self) -> None:
        cr = self.suggested()
        self.at(self.deadline(cr) - timedelta(minutes=1))
        self.assertEqual(self.expire(), [])
        self.assertEqual((self.row(cr)["status"], self.holders()), ("MONITORING", [cr]))

    def test_past_the_deadline_verified_lock_released_status_kept_and_audited(self) -> None:
        cr = self.suggested()
        vs = self.row(cr)["verification_status"]
        meta = self.row(cr)["meta_response"]
        meta["cr_edits"] = [{"by": "p1"}]
        self.at(self.deadline(cr))
        with umock.patch("ptt_meta.cr_verify.record_audit") as audit:
            out = self.expire()
        self.assertEqual([(e.cr_id, e.kind) for e in out], [(cr, "suggestion")])
        row = self.row(cr)
        self.assertEqual((row["status"], row["verification_status"], self.holders()), ("VERIFIED", vs, []))
        expired = row["meta_response"]["verification"]["proposal_expired"]
        self.assertEqual((expired["reason"], expired["deadline"]), ("suggestion", self.deadline(cr).isoformat()))
        self.assertEqual(row["meta_response"]["cr_edits"], [{"by": "p1"}])
        self.assertIn("rollback_suggested", row["meta_response"]["verification"])
        self.assertEqual(row["meta_response"]["execution"]["outcome"], "success")
        actions = [c.args[0].action for c in audit.call_args_list]
        self.assertEqual(actions, ["change_request.rollback_proposal_expired"])
        with umock.patch("ptt_meta.cr_verify.record_audit") as again:
            self.assertEqual(self.expire(), [])
        again.assert_not_called()

    def test_verify_pass_runs_the_expiry(self) -> None:
        cr = self.suggested()
        self.at(self.deadline(cr))
        out = self.verify_pass()
        self.assertEqual([e.cr_id for e in out.expired], [cr])
        self.assertEqual(self.row(cr)["status"], "VERIFIED")

    def test_running_rollback_is_not_expired(self) -> None:
        cr = self.suggested()
        rb = self.request(cr).rollback_cr_id
        self.at(self.deadline(cr) + timedelta(hours=1))
        self.assertEqual(self.expire(), [])
        self.assertEqual((self.row(cr)["status"], self.holders()), ("MONITORING", [rb]))

    def test_crs_that_never_expire_do_not_hide_later_ones(self) -> None:
        blocker = self.suggested()
        self.request(blocker)  # its rollback stays PENDING_APPROVAL: never expired
        later = self.monitoring(source="human", oid="as-2", key="k-later")
        self.clock.advance(hours=6)
        self.verify_pass(worse())
        self.assertIn("rollback_suggested", self.row(later)["meta_response"]["verification"])
        self.at(self.deadline(later) + timedelta(hours=1))
        out = expire_rollback_proposals(self.repo, tenant_id=TENANT, environ=self.env, now=self.clock(), limit=1)
        self.assertEqual([e.cr_id for e in out], [later])
        self.assertEqual((self.row(blocker)["status"], self.row(later)["status"]), ("MONITORING", "VERIFIED"))

    def test_window_end_without_suggestion_is_unchanged(self) -> None:
        cr = self.monitoring(source="human")
        self.clock.advance(hours=24)
        self.verify_pass(None)
        row = self.row(cr)
        # Review D8 point 3: VERIFIED to release the lock, verification_status kept for the UI.
        self.assertEqual((row["status"], row["verification_status"]), ("VERIFIED", "pending"))
        self.assertEqual(row["meta_response"]["verification"]["verified_note"]["verification_status_kept"], "pending")
        self.assertNotIn("proposal_expired", row["meta_response"]["verification"])


class TestDraftRollbackDeadline(ExpiryBase):
    def stuck(self) -> tuple[str, str]:
        cr = self.monitoring()
        rb = self.request(cr).rollback_cr_id
        child = self.row(rb)
        child["status"] = "DRAFT"  # an executor conflict sent it back to DRAFT (D7 outcome "draft")
        child.setdefault("meta_response", {})["execution"] = {"outcome": "draft"}
        return cr, rb

    def test_stuck_draft_rollback_past_the_deadline_releases_every_lock(self) -> None:
        cr, rb = self.stuck()
        self.at(self.deadline(cr) - timedelta(seconds=1))
        self.assertEqual(self.expire(), [])
        self.assertEqual(self.holders(), [rb])
        self.at(self.deadline(cr))
        out = self.expire()
        self.assertEqual([(e.cr_id, e.kind, e.rollback_cr_id) for e in out], [(cr, "draft_rollback", rb)])
        self.assertEqual(self.holders(), [])
        self.assertEqual((self.row(cr)["status"], self.row(rb)["status"]), ("VERIFIED", "DRAFT"))
        self.assertEqual(self.row(rb)["meta_response"]["rollback"]["expired"]["parent_cr_id"], cr)
        self.assertEqual(self.row(rb)["meta_response"]["execution"], {"outcome": "draft"})
        self.assertEqual(self.expire(), [])

    def test_two_workers_one_result(self) -> None:
        cr, _ = self.stuck()
        self.at(self.deadline(cr))
        first, second = self.expire(), self.expire()
        self.assertEqual((len(first), second), (1, []))


class TestMonitoringDefaults(unittest.TestCase):
    def test_keys_in_gd3_defaults_only(self) -> None:
        gd3 = {row.key for row in GD3_POLICY_DEFAULTS}
        gd2 = {row.key for row in POLICY_DEFAULTS}
        keys = {"monitoring.window_hours", "monitoring.checkpoints_hours",
                "monitoring.auto_rollback.budget_increase", "monitoring.auto_rollback.budget_decrease",
                "monitoring.auto_rollback.pause_adset", "monitoring.auto_rollback.creative_rotation",
                "monitoring.auto_rollback.reallocation",
                "monitoring.auto_rollback.max_auto_rollbacks_per_object_hours"}
        self.assertLessEqual(keys, gd3)
        self.assertEqual(keys & gd2, set())
        self.assertEqual(len(POLICY_DEFAULTS), 132)
        self.assertNotIn("blackout.allow_rollback", gd3 | gd2)
        generated = json.loads((REPO / "services/ptt-crm-api/src/meta-agent/policy-params.generated.json").read_text())
        self.assertNotIn("monitoring", json.dumps(generated))

    def test_appendix_a_values(self) -> None:
        self.assertEqual(policy_param("monitoring.window_hours").value,
                         {"budget_change": 24, "pause": 24, "creative_rotation": 72, "reallocation": 48})
        self.assertEqual(policy_param("monitoring.checkpoints_hours").value, (6, 24, 48, 72))
        self.assertEqual(policy_param("monitoring.auto_rollback.budget_increase").value,
                         {"metric": "cpa", "worse_than_baseline_pct": 25, "min_spend_multiple_of_target_cpa": 1})
        self.assertEqual(policy_param("monitoring.auto_rollback.max_auto_rollbacks_per_object_hours").value, 72)

    def test_cr_verify_reads_the_defaults_with_the_d8_results(self) -> None:
        self.assertEqual(dict(MONITORING_WINDOW_HOURS),
                         {"budget_change": 24, "pause": 24, "creative_rotation": 72, "reallocation": 48})
        self.assertEqual(CHECKPOINTS_HOURS, (6, 24, 48, 72))
        self.assertEqual(MAX_AUTO_ROLLBACKS_PER_OBJECT_HOURS, 72)
        self.assertEqual({k: dict(v) for k, v in AUTO_ROLLBACK_RULES.items()}, {
            "budget_increase": {"metric": "cpa", "direction": "up", "pct": 25, "min_spend_multiple_of_target_cpa": 1},
            "budget_decrease": {"metric": "results_per_day", "direction": "down", "pct": 40},
            "pause_adset": {"metric": "campaign_results", "direction": "down", "pct": 30},
            "creative_rotation": {"metric": "ctr", "direction": "down", "pct": 20, "min_impressions": 5000},
            "budget_reallocate": {"metric": "group_cpa", "direction": "up", "pct": 15},
        })
        resolved = default_resolved_policy()
        self.assertEqual(auto_rollback_rules(resolved), AUTO_ROLLBACK_RULES)
        self.assertEqual(checkpoints_hours(resolved), CHECKPOINTS_HOURS)

    def test_a_resolved_tenant_policy_overrides_and_bad_values_fall_back(self) -> None:
        params = {"monitoring.window_hours": {"budget_change": 48, "pause": "x"},
                  "monitoring.checkpoints_hours": [12, 6],
                  "monitoring.auto_rollback.budget_decrease": {"metric": "results_per_day", "drop_pct": 10},
                  "monitoring.auto_rollback.pause_adset": {"metric": "campaign_results"},
                  "monitoring.auto_rollback.max_auto_rollbacks_per_object_hours": 0}
        self.assertEqual(monitoring_windows(params)["budget_change"], 48)
        self.assertEqual(monitoring_windows(params)["pause"], 24)
        self.assertEqual(window_hours("budget_increase", params), 48)
        self.assertEqual(checkpoints_hours(params), (6, 12))
        self.assertEqual(auto_rollback_rules(params)["budget_decrease"]["pct"], 10)
        self.assertEqual(auto_rollback_rules(params)["pause_adset"]["pct"], 30)
        self.assertEqual(max_auto_rollbacks_hours(params), 72)
        self.assertIsNone(rule_from_spec({"metric": "cpa", "drop_pct": True}))


class FakeCursor:
    def __init__(self, conn: "FakeConn") -> None:
        self.conn = conn

    def __enter__(self) -> "FakeCursor":
        return self

    def __exit__(self, *exc: Any) -> None:
        return None

    def execute(self, sql: str, params: Any) -> None:
        self.conn.executed.append((" ".join(sql.split()), tuple(params)))
        self._row = None
        if "meta_entity_snapshots" in sql:
            tenant, external = params
            self._row = self.conn.budgets.get((tenant, external))

    def fetchone(self) -> Any:
        return None if self._row is None else (self._row,)


class FakeConn:
    def __init__(self, budgets: dict[tuple[str, str], Any]) -> None:
        self.budgets = budgets
        self.executed: list[tuple[str, tuple[Any, ...]]] = []

    def cursor(self) -> FakeCursor:
        return FakeCursor(self)


def _source(campaign: str) -> dict[str, Any]:
    return {"external_campaign_id": campaign, "current_daily_spend_vnd": 71234.5, "suggested_daily_budget_vnd": 99000,
            "recommendation_type": "increase", "change_pct": 10, "rationale": "r", "client_id": "00000000-0000-4000-8000-0000000000c1"}


class TestSnapshotLookupWired(unittest.TestCase):
    def publish(self, conn: Any, **kw: Any) -> RecommendationStore:
        store = RecommendationStore()
        with umock.patch.dict("os.environ", {REC_FLAG: "1"}):
            publish_budget_source({"recommendations": [_source("camp-1"), _source("camp-2")]}, store,
                                  tenant_id=TENANT, conn=conn, **kw)
        return store

    def test_conn_gives_the_snapshot_budget_of_the_tenant(self) -> None:
        conn = FakeConn({(TENANT, "camp-1"): "90000", ("other-tenant", "camp-2"): "50000"})
        olds = [r.action["old"] for r in self.publish(conn).rows.values()]
        self.assertEqual([o for o in olds if o is not None], [90000])
        self.assertEqual(sum(o is None for o in olds), 1)  # camp-2: only another tenant has a snapshot
        rls = [p for sql, p in conn.executed if "set_config" in sql]
        self.assertEqual(rls, [(TENANT,), (TENANT,)])
        self.assertTrue(all("app.meta_tenant_rls" in sql for sql, _ in conn.executed if "set_config" in sql))

    def test_no_positive_whole_budget_keeps_none_and_never_the_spend(self) -> None:
        for raw in (None, "0", "-5", "12.5", "lifetime"):
            with self.subTest(raw=raw):
                rows = self.publish(FakeConn({(TENANT, "camp-1"): raw})).rows.values()
                self.assertTrue(all(r.action["old"] is None for r in rows))
                self.assertTrue(all(r.action["old"] != 71234.5 for r in rows))

    def test_an_explicit_lookup_wins_and_flag_off_reads_nothing(self) -> None:
        conn = FakeConn({(TENANT, "camp-1"): "90000"})
        rows = self.publish(conn, budget_lookup=lambda c: 1234).rows.values()
        self.assertEqual({r.action["old"] for r in rows}, {1234})
        self.assertEqual(conn.executed, [])
        off = FakeConn({(TENANT, "camp-1"): "90000"})
        store = RecommendationStore()
        with umock.patch.dict("os.environ", {REC_FLAG: "0"}):
            publish_budget_source({"recommendations": [_source("camp-1")]}, store, tenant_id=TENANT, conn=off)
        self.assertEqual((store.rows, off.executed), ({}, []))

    def test_lookup_function(self) -> None:
        conn = FakeConn({(TENANT, "camp-1"): "90000"})
        self.assertEqual(snapshot_budget_lookup(conn, TENANT)("camp-1"), 90000)
        self.assertIsNone(snapshot_budget_lookup(conn, TENANT)("camp-x"))

    def test_fetch_without_store_is_unchanged(self) -> None:
        from ptt_meta import budget_recommend

        conn = FakeConn({})
        conn.cursor = lambda: _RowsCursor()  # type: ignore[method-assign]

        class Ctx:
            def __enter__(self) -> Any:
                return conn

            def __exit__(self, *exc: Any) -> None:
                return None

        with umock.patch.dict("os.environ", {"PTT_META_ROAS_ENABLED": "1", REC_FLAG: "1"}), \
                umock.patch.object(budget_recommend, "pg_connection", lambda: Ctx()), \
                umock.patch("ptt_meta.recommendations.publish_budget_source") as publish:
            out = budget_recommend.fetch_budget_recommendations()
        self.assertEqual(list(out), ["ok", "date_from", "date_to", "recommendations", "count", "read_only"])
        publish.assert_called_once_with(out)

    def test_fetch_with_store_publishes_on_the_open_connection(self) -> None:
        from ptt_meta import budget_recommend

        conn = FakeConn({})
        conn.cursor = lambda: _RowsCursor()  # type: ignore[method-assign]

        class Ctx:
            def __enter__(self) -> Any:
                return conn

            def __exit__(self, *exc: Any) -> None:
                return None

        store = RecommendationStore()
        with umock.patch.dict("os.environ", {"PTT_META_ROAS_ENABLED": "1"}), \
                umock.patch.object(budget_recommend, "pg_connection", lambda: Ctx()), \
                umock.patch("ptt_meta.recommendations.publish_budget_source") as publish:
            out = budget_recommend.fetch_budget_recommendations(store=store, tenant_id=TENANT)
        publish.assert_called_once_with(out, store, tenant_id=TENANT, conn=conn)


class _RowsCursor:
    def __enter__(self) -> "_RowsCursor":
        return self

    def __exit__(self, *exc: Any) -> None:
        return None

    def execute(self, sql: str, params: Any) -> None:
        return None

    def fetchall(self) -> list[Any]:
        return []


if __name__ == "__main__":
    unittest.main()
