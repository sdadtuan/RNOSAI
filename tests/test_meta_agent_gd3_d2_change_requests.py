"""GĐ3 D2: ChangeRequest state machine, idempotency and one-active-CR-per-object locks (in memory).

The same rules against a real Postgres are in test_meta_agent_gd3_d2_db.py.
"""
from __future__ import annotations

import unittest

from ptt_meta.audit_stub import ListAuditSink
from ptt_meta.change_requests import (
    ACTIVE_STATES,
    ALLOWED_TRANSITIONS,
    CHANGE_TYPE_BY_ACTION,
    FLAG,
    LEGACY_STATUS_MAP,
    STATES,
    TERMINAL_STATES,
    ChangeItem,
    ChangeRequestCoreDisabled,
    ChangeRequestError,
    IdempotencyConflictError,
    InMemoryChangeRequestRepository,
    InvalidTransitionError,
    ObjectLockedError,
    canonical_json,
    change_type_for,
    check_transition,
    create_change_request,
    fingerprint,
    transition_change_request,
)
from ptt_meta.workflow_port import WorkflowIdempotencyConflict

TA = "00000000-0000-4000-8000-0000000000a1"
TB = "00000000-0000-4000-8000-0000000000b1"
CLIENT = "00000000-0000-4000-8000-00000000c001"
REC = "00000000-0000-4000-8000-00000000e001"
ON = {FLAG: "1"}

EXPECTED = {
    "DRAFT": {"POLICY_CHECK"},
    "POLICY_CHECK": {"REJECTED_BY_POLICY", "PENDING_APPROVAL", "SCHEDULED"},
    "PENDING_APPROVAL": {"APPROVED", "REJECTED", "EXPIRED", "CANCELLED"},
    "APPROVED": {"SCHEDULED"},
    "SCHEDULED": {"ON_HOLD", "QUEUED", "CANCELLED"},
    "ON_HOLD": {"SCHEDULED", "QUEUED", "CANCELLED", "EXPIRED"},
    "QUEUED": {"EXECUTING", "ON_HOLD", "CANCELLED"},
    "EXECUTING": {"SUCCESS", "PARTIAL", "FAILED", "DRAFT"},
    "SUCCESS": {"MONITORING"},
    "PARTIAL": {"MONITORING"},
    "MONITORING": {"VERIFIED", "ROLLED_BACK"},
}
TERMINAL = {"REJECTED_BY_POLICY", "REJECTED", "EXPIRED", "CANCELLED", "FAILED", "VERIFIED", "ROLLED_BACK"}

# Shortest allowed path from DRAFT to every state (BFS over EXPECTED).
def _paths() -> dict[str, list[str]]:
    paths = {"DRAFT": ["DRAFT"]}
    queue = ["DRAFT"]
    while queue:
        cur = queue.pop(0)
        for nxt in sorted(EXPECTED.get(cur, ())):
            if nxt not in paths:
                paths[nxt] = paths[cur] + [nxt]
                queue.append(nxt)
    return paths


PATHS = _paths()


def item(object_id: str = "cmp-1", level: str = "campaign", old=100000, new=120000) -> ChangeItem:
    return ChangeItem(object_level=level, object_id=object_id, old_value=old, new_value=new)


class Base(unittest.TestCase):
    def setUp(self) -> None:
        self.repo = InMemoryChangeRequestRepository()
        self.audit = ListAuditSink()

    def create(self, key: str = "k1", tenant: str = TA, items=None, **kw):
        args = dict(
            tenant_id=tenant, client_id=CLIENT, submitted_by="user-1", source="human", idempotency_key=key,
            items=items or [item()], action="increase_budget", environ=ON, audit_sink=self.audit,
        )
        args.update(kw)
        return create_change_request(self.repo, **args)

    def move(self, cr_id: str, path: list[str], tenant: str = TA) -> None:
        for a, b in zip(path, path[1:]):
            transition_change_request(self.repo, tenant_id=tenant, cr_id=cr_id, from_state=a, to_state=b,
                                      idempotency_key=f"{a}->{b}", environ=ON)

    def locks(self, tenant: str = TA) -> dict:
        return {k[1:]: v for k, v in self.repo.store.locks.items() if k[0] == tenant}


class TestStateMachine(unittest.TestCase):
    def test_eighteen_states(self) -> None:
        self.assertEqual(len(STATES), 18)
        self.assertEqual(len(set(STATES)), 18)
        self.assertEqual(set(ALLOWED_TRANSITIONS), set(STATES))

    def test_full_18x18_matrix(self) -> None:
        for a in STATES:
            for b in STATES:
                allowed = b in EXPECTED.get(a, set())
                with self.subTest(a=a, b=b):
                    if allowed:
                        check_transition(a, b)
                    else:
                        with self.assertRaises(InvalidTransitionError):
                            check_transition(a, b)
        self.assertEqual(sum(len(v) for v in ALLOWED_TRANSITIONS.values()), sum(len(v) for v in EXPECTED.values()))

    def test_terminal_and_active(self) -> None:
        self.assertEqual(set(TERMINAL_STATES), TERMINAL)
        self.assertEqual(set(ACTIVE_STATES), set(STATES) - TERMINAL)
        for state in TERMINAL:
            self.assertEqual(ALLOWED_TRANSITIONS[state], frozenset())

    def test_every_state_reachable_from_draft(self) -> None:
        self.assertEqual(set(PATHS), set(STATES))

    def test_legacy_map(self) -> None:
        self.assertEqual(set(LEGACY_STATUS_MAP),
                         {"pending_approval", "approved", "rejected", "executed", "execution_failed", "withdrawn"})
        self.assertTrue(set(LEGACY_STATUS_MAP.values()) <= set(STATES))

    def test_change_type_map_only_uses_existing_check_values(self) -> None:
        self.assertTrue(set(CHANGE_TYPE_BY_ACTION.values()) <= {"daily_budget", "status", "name"})
        self.assertEqual(change_type_for("pause_review"), "status")


class TestFlag(Base):
    def test_off_by_default(self) -> None:
        with self.assertRaises(ChangeRequestCoreDisabled):
            self.create(environ={})
        with self.assertRaises(ChangeRequestCoreDisabled):
            transition_change_request(self.repo, tenant_id=TA, cr_id=REC, from_state="DRAFT",
                                      to_state="POLICY_CHECK", idempotency_key="x", environ={})
        self.assertEqual(self.repo.store.rows, {})


class TestCreate(Base):
    def test_creates_draft_items_locks_workflow_and_audit(self) -> None:
        res = self.create(items=[item("cmp-1"), item("ads-2", "adset", 1, 2)])
        self.assertTrue(res.created)
        cr = res.change_request
        self.assertEqual(cr.status, "DRAFT")
        row = self.repo.store.rows[(TA, cr.id)]
        self.assertEqual(row["change_type"], "daily_budget")
        self.assertEqual(row["external_campaign_id"], "cmp-1")
        self.assertEqual(row["old_value"], {"value": 100000})
        self.assertEqual(len([i for i in self.repo.store.items if i["cr_id"] == cr.id]), 2)
        self.assertEqual(self.locks(), {("adset", "ads-2"): cr.id, ("campaign", "cmp-1"): cr.id})
        self.assertEqual(self.repo.store.workflow.states[(TA, f"cr:{cr.id}")], ("change_request", "DRAFT"))
        self.assertEqual([e.action for e in self.audit.events], ["change_request.created"])

    def test_adset_level_takes_parent_campaign_for_external_campaign_id(self) -> None:
        cr = self.create(items=[item("ads-9", "adset")], campaign_id="cmp-parent").change_request
        self.assertEqual(self.repo.store.rows[(TA, cr.id)]["external_campaign_id"], "cmp-parent")
        cr2 = self.create("k2", items=[item("ad-9", "ad")]).change_request
        self.assertEqual(self.repo.store.rows[(TA, cr2.id)]["external_campaign_id"], "ad-9")

    def test_validation(self) -> None:
        for kw, code in (
            ({"tenant_id": "x"}, "tenant_id_invalid"),
            ({"idempotency_key": "  "}, "idempotency_key_required"),
            ({"source": "robot"}, "source_invalid"),
            ({"risk_level": "R9"}, "risk_level_invalid"),
            ({"items": [item(level="page")]}, "object_level_invalid"),
            ({"action": "create_lookalike"}, "change_type_unknown"),
        ):
            with self.subTest(code=code), self.assertRaises(ChangeRequestError) as ctx:
                self.create(**kw)
            self.assertEqual(ctx.exception.code, code)
        self.assertEqual(self.repo.store.rows, {})


class TestIdempotency(Base):
    def test_same_key_same_content_returns_existing(self) -> None:
        first = self.create(items=[item("a"), item("b")], recommendation_id=REC)
        again = self.create(items=[item("b"), item("a")], recommendation_id=REC)
        self.assertFalse(again.created)
        self.assertEqual(again.change_request.id, first.change_request.id)
        self.assertEqual(len(self.repo.store.rows), 1)
        self.assertEqual(len(self.audit.events), 1)

    def test_same_key_other_content_conflicts(self) -> None:
        first = self.create()
        for kw in ({"items": [item(new=999)]}, {"action": "decrease_budget"}, {"recommendation_id": REC},
                   {"diff": {"x": 1}}, {"precondition": {"v": 1}}, {"source": "agent"}):
            with self.subTest(kw=kw), self.assertRaises(IdempotencyConflictError) as ctx:
                self.create(**kw)
            self.assertEqual(ctx.exception.cr_id, first.change_request.id)

    def test_key_is_per_tenant(self) -> None:
        a = self.create(tenant=TA)
        b = self.create(tenant=TB)
        self.assertTrue(b.created)
        self.assertNotEqual(a.change_request.id, b.change_request.id)

    def test_fingerprint_is_order_independent_and_canonical(self) -> None:
        f1 = fingerprint(client_id=CLIENT, source="human", action="a", items=[item("x"), item("y")],
                         diff={"b": 1, "a": "Tăng"})
        f2 = fingerprint(client_id=CLIENT, source="human", action="a", items=[item("y"), item("x")],
                         diff={"a": "Tăng", "b": 1})
        self.assertEqual(f1, f2)
        self.assertEqual(canonical_json({"b": [1, None], "a": "Tăng"}), '{"a":"Tăng","b":[1,null]}')

    def test_fingerprint_known_value_shared_with_typescript(self) -> None:
        # Same input and digest are asserted in change-requests.spec.ts.
        fp = fingerprint(client_id=CLIENT, source="human", action="increase_budget",
                         items=[item("cmp-1", old={"daily_budget": 100000}, new={"daily_budget": 120000})],
                         recommendation_id=REC, precondition={"daily_budget": 100000},
                         diff={"type": "budget", "pct": 20})
        self.assertEqual(fp, FINGERPRINT_FIXTURE)
        fp_float = fingerprint(client_id=CLIENT, source="human", action="increase_budget",
                               items=[item("cmp-1", old={"daily_budget": 100000.0}, new={"daily_budget": 120000.0})],
                               recommendation_id=REC, precondition={"daily_budget": 100000.0},
                               diff={"type": "budget", "pct": 20.0})
        self.assertEqual(fp_float, FINGERPRINT_FIXTURE)

    def test_canonical_json_and_fingerprint_normalize_numbers_matching_typescript(self) -> None:
        sample = {
            "int": 1,
            "float_int": 1.0,
            "neg_zero": -0.0,
            "frac": 2.5,
            "neg": -3.0,
            "neg_frac": -7.25,
            "bools": [True, False],
            "nested": {"arr": [0.0, 10.0, {"k": -42.0, "v": 0.125}]},
        }
        self.assertEqual(
            canonical_json(sample),
            '{"bools":[true,false],"float_int":1,"frac":2.5,"int":1,"neg":-3,"neg_frac":-7.25,"neg_zero":0,"nested":{"arr":[0,10,{"k":-42,"v":0.125}]}}',
        )
        self.assertEqual(canonical_json(1.0), canonical_json(1))
        self.assertEqual(canonical_json(-0.0), "0")
        self.assertEqual(canonical_json(True), "true")
        self.assertEqual(canonical_json(False), "false")
        fp = fingerprint(
            client_id=CLIENT,
            source="human",
            action="pause_review",
            items=[ChangeItem("adset", "ads-1", {"budget": 100.0, "zero": -0.0}, {"budget": 100, "frac": 2.5, "neg": -5.0, "ok": True})],
            recommendation_id=REC,
            precondition={"n": 1.0},
            diff=sample,
        )
        self.assertEqual(fp, NUMBER_FINGERPRINT_FIXTURE)


FINGERPRINT_FIXTURE = "db33779b1f6701ccc4dfde863f8f0b85150f1126b93cd9a6774e3bbc12b85875"
NUMBER_FINGERPRINT_FIXTURE = "44335279801d02842a48447524eba426527bb3ec22dd6eb8fef73792a8f9cd84"


class TestLocks(Base):
    def test_second_cr_on_same_object_is_refused_and_rolled_back(self) -> None:
        first = self.create("k1", items=[item("cmp-1")])
        before = (dict(self.repo.store.rows), len(self.repo.store.items), dict(self.repo.store.locks),
                  len(self.repo.store.workflow.steps))
        with self.assertRaises(ObjectLockedError) as ctx:
            self.create("k2", items=[item("cmp-2"), item("cmp-1", new=5)])
        self.assertEqual(ctx.exception.held_by, first.change_request.id)
        after = (dict(self.repo.store.rows), len(self.repo.store.items), dict(self.repo.store.locks),
                 len(self.repo.store.workflow.steps))
        self.assertEqual(before, after)

    def test_lock_held_in_every_active_state_and_released_in_every_terminal_state(self) -> None:
        for n, target in enumerate(sorted(STATES)):
            with self.subTest(state=target):
                obj = f"cmp-{n}"
                cr = self.create(f"lock-{n}", items=[item(obj)]).change_request
                self.move(cr.id, PATHS[target])
                self.assertEqual(self.repo.store.rows[(TA, cr.id)]["status"], target)
                if target in TERMINAL:
                    self.assertNotIn(("campaign", obj), self.locks())
                    nxt = self.create(f"lock-{n}-next", items=[item(obj)])
                    self.assertTrue(nxt.created)
                else:
                    self.assertEqual(self.locks()[("campaign", obj)], cr.id)
                    with self.assertRaises(ObjectLockedError):
                        self.create(f"lock-{n}-next", items=[item(obj)])

    def test_multi_item_terminal_releases_every_lock(self) -> None:
        cr = self.create(items=[item("c"), item("s1", "adset"), item("s2", "adset")]).change_request
        self.assertEqual(len(self.locks()), 3)
        self.move(cr.id, ["DRAFT", "POLICY_CHECK", "REJECTED_BY_POLICY"])
        self.assertEqual(self.locks(), {})

    def test_locks_are_per_tenant(self) -> None:
        self.create(tenant=TA)
        self.assertTrue(self.create(tenant=TB).created)
        self.assertEqual(len(self.locks(TA)), 1)
        self.assertEqual(len(self.locks(TB)), 1)

    def test_duplicate_objects_lock_once(self) -> None:
        cr = self.create(items=[item("c", new=1), item("c", new=2)]).change_request
        self.assertEqual(self.locks(), {("campaign", "c"): cr.id})


class TestLegacyRows(Base):
    def legacy(self, status: str, campaign: str = "cmp-1", tenant: str = TA) -> None:
        self.repo.store.legacy.append({"id": f"legacy-{status}", "tenant_id": tenant, "channel": "meta",
                                       "external_campaign_id": campaign, "status": status})

    def test_pending_or_approved_legacy_row_blocks(self) -> None:
        for status in ("pending_approval", "approved"):
            with self.subTest(status=status):
                self.repo = InMemoryChangeRequestRepository()
                self.legacy(status)
                with self.assertRaises(ObjectLockedError) as ctx:
                    self.create()
                self.assertEqual(ctx.exception.held_by, f"legacy-{status}")
                self.assertEqual(self.repo.store.rows, {})

    def test_legacy_parent_campaign_blocks_adset_cr(self) -> None:
        for status in ("pending_approval", "approved"):
            with self.subTest(status=status):
                self.repo = InMemoryChangeRequestRepository()
                self.legacy(status, "cmp-parent")
                with self.assertRaises(ObjectLockedError) as ctx:
                    self.create(items=[item("ads-1", "adset")], campaign_id="cmp-parent")
                self.assertEqual((ctx.exception.object_level, ctx.exception.object_id, ctx.exception.held_by),
                                 ("campaign", "cmp-parent", f"legacy-{status}"))
        self.repo = InMemoryChangeRequestRepository()
        for closed in ("rejected", "executed", "execution_failed", "withdrawn"):
            self.legacy(closed, "cmp-parent")
        res = self.create(items=[item("ads-1", "adset")], campaign_id="cmp-parent")
        self.assertTrue(res.created)
        self.assertEqual(self.repo.store.rows[(TA, res.change_request.id)]["external_campaign_id"], "cmp-parent")

    def test_closed_legacy_rows_and_other_tenants_do_not_block(self) -> None:
        for status in ("rejected", "executed", "execution_failed", "withdrawn"):
            self.legacy(status)
        self.legacy("pending_approval", tenant=TB)
        self.legacy("pending_approval", campaign="other")
        self.assertTrue(self.create().created)


class TestTransition(Base):
    def test_cas_and_replay(self) -> None:
        cr = self.create().change_request
        r1 = transition_change_request(self.repo, tenant_id=TA, cr_id=cr.id, from_state="DRAFT",
                                       to_state="POLICY_CHECK", idempotency_key="t1", actor_id="u", environ=ON)
        self.assertFalse(r1.replayed)
        self.assertEqual(r1.change_request.status, "POLICY_CHECK")
        self.assertEqual(r1.step.actor_id, "u")
        self.move(cr.id, ["POLICY_CHECK", "PENDING_APPROVAL"])
        r2 = transition_change_request(self.repo, tenant_id=TA, cr_id=cr.id, from_state="DRAFT",
                                       to_state="POLICY_CHECK", idempotency_key="t1", environ=ON)
        self.assertTrue(r2.replayed)
        self.assertEqual(r2.step, r1.step)
        self.assertEqual(self.repo.store.rows[(TA, cr.id)]["status"], "PENDING_APPROVAL")

    def test_stale_from_state_conflicts(self) -> None:
        cr = self.create().change_request
        self.move(cr.id, ["DRAFT", "POLICY_CHECK"])
        with self.assertRaises(Exception):
            transition_change_request(self.repo, tenant_id=TA, cr_id=cr.id, from_state="DRAFT",
                                      to_state="POLICY_CHECK", idempotency_key="other", environ=ON)
        self.assertEqual(self.repo.store.rows[(TA, cr.id)]["status"], "POLICY_CHECK")

    def test_key_reused_for_other_transition_conflicts(self) -> None:
        cr = self.create().change_request
        self.move(cr.id, ["DRAFT", "POLICY_CHECK"])
        with self.assertRaises(WorkflowIdempotencyConflict):
            transition_change_request(self.repo, tenant_id=TA, cr_id=cr.id, from_state="POLICY_CHECK",
                                      to_state="SCHEDULED", idempotency_key="DRAFT->POLICY_CHECK", environ=ON)

    def test_disallowed_transition_writes_nothing(self) -> None:
        cr = self.create().change_request
        steps = len(self.repo.store.workflow.steps)
        with self.assertRaises(InvalidTransitionError):
            transition_change_request(self.repo, tenant_id=TA, cr_id=cr.id, from_state="DRAFT",
                                      to_state="EXECUTING", idempotency_key="x", environ=ON)
        self.assertEqual(len(self.repo.store.workflow.steps), steps)

    def test_other_tenant_cannot_see_cr(self) -> None:
        cr = self.create(tenant=TA).change_request
        with self.assertRaises(ChangeRequestError) as ctx:
            transition_change_request(self.repo, tenant_id=TB, cr_id=cr.id, from_state="DRAFT",
                                      to_state="POLICY_CHECK", idempotency_key="x", environ=ON)
        self.assertEqual(ctx.exception.code, "not_found")

    def test_executing_back_to_draft_keeps_lock(self) -> None:
        cr = self.create().change_request
        self.move(cr.id, ["DRAFT", "POLICY_CHECK", "SCHEDULED", "QUEUED", "EXECUTING", "DRAFT"])
        self.assertEqual(self.locks()[("campaign", "cmp-1")], cr.id)


if __name__ == "__main__":
    unittest.main()
