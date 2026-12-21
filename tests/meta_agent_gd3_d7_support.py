"""Shared fixtures for the GĐ3 D7 unit tests (in memory, MetaWriteMock, FakeClock; no DB, no network, no model)."""
from __future__ import annotations

import os
import unittest
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Iterator
from unittest import mock as umock

from ptt_meta.change_requests import (
    ChangeItem,
    InMemoryChangeRequestRepository,
    InMemoryChangeRequestStore,
    create_change_request,
    transition_change_request,
)
from ptt_meta.meta_write_mock import FakeClock, MetaWriteMock
from ptt_meta.write_gateway import WriteQuotaGate

TENANT = "d7000000-0000-4000-8000-00000000000a"
OTHER = "d7000000-0000-4000-8000-00000000000b"
CLIENT = "d7000000-0000-4000-8000-0000000000ca"
ACT = "act_1"
HCM = "Asia/Ho_Chi_Minh"
LA = "America/Los_Angeles"
CR_CORE = "PTT_META_AGENT_CR_CORE_ENABLED"
POLICY_LIVE = "PTT_META_AGENT_POLICY_LIVE_ENABLED"
APPROVAL = "PTT_META_AGENT_CR_APPROVAL_ENABLED"
EXECUTOR = "PTT_META_AGENT_EXECUTOR_ENABLED"
GATEWAY = "PTT_META_AGENT_WRITE_GATEWAY_ENABLED"
ENV = {CR_CORE: "1", POLICY_LIVE: "1", APPROVAL: "1", EXECUTOR: "1", GATEWAY: "1"}
D6_ENV = {CR_CORE: "1", POLICY_LIVE: "1", APPROVAL: "1"}
DAY = datetime(2026, 12, 19, 6, 0, tzinfo=timezone.utc)  # 13:00 in Ho Chi Minh, 22:00 (Dec 18) in Los Angeles
ROLES = [("m1", "media_buyer"), ("p1", "approver"), ("a1", "admin_tenant"), ("x1", "account_manager")]
PILOT_ENV = ("PTT_META_CAMPAIGN_WRITE_STUB", "PTT_META_CAMPAIGN_WRITE_PILOT", "PTT_META_CAMPAIGN_WRITE_PILOT_CLIENTS",
             "PTT_META_CAMPAIGN_WRITE_PILOT_CAMPAIGNS")


def fresh(**kw: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "caps": ["meta_agent_rec:decide"], "in_client_scope": True, "data_age_minutes": 10,
        "learning_status": "SUCCESS", "days_since_significant_edit": 30, "batches_this_week": 0,
        "days_since_last_scale_step": 10, "hours_since_edit": 48, "seconds_since_edit": 3600,
        "cr_count_today": 0, "shift_pct_today": 0, "budget_changes_24h": [],
    }
    base.update(kw)
    return base


@contextmanager
def pilot(**values: str) -> Iterator[None]:
    """Set the FR-8.6 gate variables for one block (campaign_write_allowed reads os.environ) and restore them."""
    cleared = {name: "" for name in PILOT_ENV}
    cleared.update(values)
    with umock.patch.dict(os.environ, cleared):
        yield


class D7Base(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock(DAY)
        self.env = dict(ENV)
        self.store = InMemoryChangeRequestStore(clock=self.clock)
        self.repo = InMemoryChangeRequestRepository(self.store)
        self.store.role_assignments.extend((TENANT, user, role) for user, role in ROLES)
        self.mock = MetaWriteMock(clock=self.clock)
        self.gate = self.new_gate()
        self._pilot = pilot(PTT_META_CAMPAIGN_WRITE_STUB="1")
        self._pilot.__enter__()
        self.addCleanup(self._pilot.__exit__, None, None, None)

    def new_gate(self, **kw: Any) -> WriteQuotaGate:
        return WriteQuotaGate(mock=self.mock, clock=self.clock, environ=self.env, default_access_tier="limited", **kw)

    def create(self, items: list[ChangeItem], *, action: str = "decrease_budget", key: str = "k1", tz: str | None = HCM,
               source: str = "agent", submitted_by: str = "c1", **kw: Any) -> str:
        res = create_change_request(
            self.repo, tenant_id=TENANT, client_id=CLIENT, submitted_by=submitted_by, source=source,
            idempotency_key=key, items=items, action=action, account_timezone=tz, ad_account_id=ACT,
            currency=kw.pop("currency", "VND"), environ={CR_CORE: "1"}, **kw,
        )
        return res.change_request.id

    def walk(self, cr: str, *path: str) -> None:
        current = self.row(cr)["status"]
        for target in path:
            transition_change_request(self.repo, tenant_id=TENANT, cr_id=cr, from_state=current, to_state=target,
                                      idempotency_key=f"test:{current}:{target}", environ={CR_CORE: "1"})
            current = target

    def scheduled(self, items: list[ChangeItem] | None = None, **kw: Any) -> str:
        """A CR already in SCHEDULED (DRAFT -> POLICY_CHECK -> PENDING_APPROVAL -> APPROVED -> SCHEDULED)."""
        cr = self.create(items or [ChangeItem("adset", "as-1", 100, 95)], **kw)
        self.walk(cr, "POLICY_CHECK", "PENDING_APPROVAL", "APPROVED", "SCHEDULED")
        return cr

    def row(self, cr: str) -> dict[str, Any]:
        return self.store.rows[(TENANT, cr)]

    def items(self, cr: str) -> list[dict[str, Any]]:
        return [i for i in self.store.items if i["cr_id"] == cr]

    def locks(self, cr: str) -> list[Any]:
        return [k for k, v in self.store.locks.items() if v == cr]

    def keys(self, cr: str) -> list[str]:
        return [s.idempotency_key for s in self.store.workflow.steps if s.workflow_id == f"cr:{cr}"]

    def applied_writes(self) -> list[Any]:
        return [c for c in self.mock.calls if c[2].ok and not c[2].replayed]
