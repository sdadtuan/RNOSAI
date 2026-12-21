"""Mock Meta write transport for GĐ3 tests (Q-D3). Never opens a network connection.

Models the three Meta write limits with an injectable clock so tests are fast and
deterministic:
1. At most 100 mutations per second per (app_id, ad_account_id).
2. At most 4 budget changes (daily_budget / lifetime_budget) per ad set in any rolling hour.
3. At most 10 spend_cap changes per ad account per calendar day (account timezone).

It also models idempotent replay by meta_call_key, precondition checks against a
snapshot (E_CONFLICT), the KILL_K0 emergency stop, and injected faults for D4/D7/D8/D14
(613/4841018, 80004, code 4, E_AUTH, timeout).

Order of checks in write():
1. Missing meta_call_key -> E_INVALID.
2. KILL_K0 engaged -> E_KILL_K0 (before anything else, replays included).
3. meta_call_key already used: same request fingerprint -> the first result, replayed=True;
   different fingerprint -> E_IDEMPOTENCY_CONFLICT, nothing applied, first result kept.
4. Injected fault.
5. 100 QPS window per (app_id, ad_account_id).
6. Object, field and value validation; precondition (E_CONFLICT).
7. Budget changes per ad set per hour; spend_cap changes per account per day.
8. Apply and remember the result and fingerprint under meta_call_key.

Error codes are the ones Meta documents for these cases as far as the plan knows them;
the write gateway (D4) must confirm them against the Graph version in use.

Spec Appendix D maps 613/4841018 to E_EDIT_TOO_SOON (same object edited within 30s), while the
default mock uses that pair for its 4-budget-changes-per-hour limit. `edit_gap_seconds` (default
None, off) opts into the spec behaviour: a second successful write to the same object inside the
gap returns E_EDIT_TOO_SOON with 613/4841018, checked before the hourly budget limit.
"""
from __future__ import annotations

import json
from collections import defaultdict, deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone, tzinfo
from typing import Any, Callable, Mapping

from ptt_meta.agent_flags import kill_k0_engaged

Clock = Callable[[], datetime]

QPS_LIMIT = 100
BUDGET_CHANGES_PER_HOUR = 4
SPEND_CAP_CHANGES_PER_DAY = 10

BUDGET_FIELDS = frozenset({"daily_budget", "lifetime_budget"})
WRITE_FIELDS = frozenset({"daily_budget", "lifetime_budget", "status", "name", "url_tags", "spend_cap"})
STATUSES = frozenset({"PAUSED", "ACTIVE"})

E_OK = "OK"
E_KILL_K0 = "E_KILL_K0"
E_RATE_LIMIT = "E_RATE_LIMIT"
E_BUDGET_CHANGE_LIMIT = "E_BUDGET_CHANGE_LIMIT"
E_SPEND_CAP_CHANGE_LIMIT = "E_SPEND_CAP_CHANGE_LIMIT"
E_CONFLICT = "E_CONFLICT"
E_INVALID = "E_INVALID"
E_NOT_FOUND = "E_NOT_FOUND"
E_AUTH = "E_AUTH"
E_TIMEOUT = "E_TIMEOUT"
E_APP_RATE_LIMIT = "E_APP_RATE_LIMIT"
E_IDEMPOTENCY_CONFLICT = "E_IDEMPOTENCY_CONFLICT"
E_EDIT_TOO_SOON = "E_EDIT_TOO_SOON"

# (error, Meta code, Meta subcode)
_LIMIT_CODES = {
    E_RATE_LIMIT: (80004, None),
    E_BUDGET_CHANGE_LIMIT: (613, 4841018),
    E_SPEND_CAP_CHANGE_LIMIT: (613, None),
    E_EDIT_TOO_SOON: (613, 4841018),
}

# Names accepted by inject_fault().
FAULTS: Mapping[str, tuple[str, int | None, int | None]] = {
    "613/4841018": (E_BUDGET_CHANGE_LIMIT, 613, 4841018),
    "80004": (E_RATE_LIMIT, 80004, None),
    "4": (E_APP_RATE_LIMIT, 4, None),
    "E_AUTH": (E_AUTH, 190, None),
    "timeout": (E_TIMEOUT, None, None),
}


@dataclass(frozen=True)
class MetaWriteRequest:
    meta_call_key: str
    ad_account_id: str
    object_id: str
    field: str
    value: Any
    expected: Any = None
    check_expected: bool = False


@dataclass(frozen=True)
class MetaWriteResult:
    ok: bool
    error: str
    applied: bool
    replayed: bool = False
    code: int | None = None
    subcode: int | None = None
    before: Any = None
    after: Any = None
    retry_after: datetime | None = None


def request_fingerprint(req: MetaWriteRequest) -> str:
    """Canonical JSON of everything a meta_call_key stands for (the key itself excluded)."""
    return json.dumps(
        {
            "ad_account_id": req.ad_account_id,
            "object_id": req.object_id,
            "field": req.field,
            "value": req.value,
            "expected": req.expected,
            "check_expected": req.check_expected,
        },
        sort_keys=True,
        separators=(",", ":"),
        default=str,
    )


@dataclass
class _Fault:
    name: str
    remaining: int
    object_id: str | None
    applied: bool


@dataclass
class MetaWriteMock:
    clock: Clock
    app_id: str = "app-test"
    account_tz: tzinfo = timezone.utc
    kill_k0: Callable[[], bool] = kill_k0_engaged
    qps_limit: int = QPS_LIMIT
    budget_changes_per_hour: int = BUDGET_CHANGES_PER_HOUR
    spend_cap_changes_per_day: int = SPEND_CAP_CHANGES_PER_DAY
    edit_gap_seconds: int | None = None
    objects: dict[str, dict[str, Any]] = field(default_factory=dict)
    owners: dict[str, str] = field(default_factory=dict)
    calls: list[tuple[datetime, MetaWriteRequest, MetaWriteResult]] = field(default_factory=list)
    _results: dict[str, MetaWriteResult] = field(default_factory=dict)
    _fingerprints: dict[str, str] = field(default_factory=dict)
    _qps: dict[tuple[str, str], deque[datetime]] = field(default_factory=lambda: defaultdict(deque))
    _budget: dict[str, deque[datetime]] = field(default_factory=lambda: defaultdict(deque))
    _spend_cap: dict[str, list[datetime]] = field(default_factory=lambda: defaultdict(list))
    _faults: list[_Fault] = field(default_factory=list)
    _last_edit: dict[str, datetime] = field(default_factory=dict)

    def seed(self, object_id: str, ad_account_id: str, **fields: Any) -> None:
        """Create an ad set, campaign, ad or (object_id == ad_account_id) the ad account itself."""
        self.objects[object_id] = dict(fields)
        self.owners[object_id] = ad_account_id

    def inject_fault(self, name: str, *, times: int = 1, object_id: str | None = None, applied: bool = False) -> None:
        """Make the next `times` matching calls fail with `name`. For "timeout", `applied`
        says whether Meta applied the change before the connection dropped."""
        if name not in FAULTS:
            raise ValueError(f"unknown fault {name!r}")
        self._faults.append(_Fault(name, times, object_id, applied))

    def write(self, request: MetaWriteRequest) -> MetaWriteResult:
        result = self._write(request)
        self.calls.append((self.clock(), request, result))
        return result

    def _write(self, req: MetaWriteRequest) -> MetaWriteResult:
        if not str(req.meta_call_key or "").strip():
            return MetaWriteResult(False, E_INVALID, False)
        if self.kill_k0():
            return MetaWriteResult(False, E_KILL_K0, False)
        if req.meta_call_key in self._results:
            if self._fingerprints[req.meta_call_key] != request_fingerprint(req):
                return MetaWriteResult(False, E_IDEMPOTENCY_CONFLICT, False, True)
            first = self._results[req.meta_call_key]
            return MetaWriteResult(
                first.ok, first.error, first.applied, True, first.code, first.subcode, first.before, first.after
            )
        now = self.clock()

        fault = self._take_fault(req)
        if fault is not None:
            error, code, subcode = FAULTS[fault.name]
            if error == E_TIMEOUT and fault.applied and self._validate(req) is None:
                self._remember(req, self._apply(req, now))
            return MetaWriteResult(False, error, False, code=code, subcode=subcode)

        window = self._qps[(self.app_id, req.ad_account_id)]
        while window and window[0] <= now - timedelta(seconds=1):
            window.popleft()
        if len(window) >= self.qps_limit:
            return self._limited(E_RATE_LIMIT, window[0] + timedelta(seconds=1))
        window.append(now)

        invalid = self._validate(req)
        if invalid is not None:
            return invalid
        current = self.objects[req.object_id].get(req.field)
        if req.check_expected and current != req.expected:
            return MetaWriteResult(False, E_CONFLICT, False, before=current)

        if self.edit_gap_seconds is not None:
            last = self._last_edit.get(req.object_id)
            gap = timedelta(seconds=self.edit_gap_seconds)
            if last is not None and now < last + gap:
                return self._limited(E_EDIT_TOO_SOON, last + gap)

        if req.field in BUDGET_FIELDS:
            changes = self._budget[req.object_id]
            while changes and changes[0] <= now - timedelta(hours=1):
                changes.popleft()
            if len(changes) >= self.budget_changes_per_hour:
                return self._limited(E_BUDGET_CHANGE_LIMIT, changes[0] + timedelta(hours=1))
        if req.field == "spend_cap":
            today = now.astimezone(self.account_tz).date()
            changes_today = [t for t in self._spend_cap[req.object_id] if t.astimezone(self.account_tz).date() == today]
            if len(changes_today) >= self.spend_cap_changes_per_day:
                local = now.astimezone(self.account_tz)
                next_day = datetime.combine(today + timedelta(days=1), datetime.min.time(), tzinfo=local.tzinfo)
                return self._limited(E_SPEND_CAP_CHANGE_LIMIT, next_day)

        result = self._apply(req, now)
        self._remember(req, result)
        return result

    def _remember(self, req: MetaWriteRequest, result: MetaWriteResult) -> None:
        self._results[req.meta_call_key] = result
        self._fingerprints[req.meta_call_key] = request_fingerprint(req)

    def _take_fault(self, req: MetaWriteRequest) -> _Fault | None:
        for fault in self._faults:
            if fault.remaining > 0 and fault.object_id in (None, req.object_id):
                fault.remaining -= 1
                return fault
        return None

    def _limited(self, error: str, retry_after: datetime) -> MetaWriteResult:
        code, subcode = _LIMIT_CODES[error]
        return MetaWriteResult(False, error, False, code=code, subcode=subcode, retry_after=retry_after)

    def _validate(self, req: MetaWriteRequest) -> MetaWriteResult | None:
        if req.object_id not in self.objects:
            return MetaWriteResult(False, E_NOT_FOUND, False)
        if self.owners[req.object_id] != req.ad_account_id:
            return MetaWriteResult(False, E_NOT_FOUND, False)
        if req.field not in WRITE_FIELDS:
            return MetaWriteResult(False, E_INVALID, False)
        if req.field == "spend_cap" and req.object_id != req.ad_account_id:
            return MetaWriteResult(False, E_INVALID, False)
        if req.field in BUDGET_FIELDS | {"spend_cap"}:
            if isinstance(req.value, bool) or not isinstance(req.value, int) or req.value <= 0:
                return MetaWriteResult(False, E_INVALID, False)
        if req.field == "status" and req.value not in STATUSES:
            return MetaWriteResult(False, E_INVALID, False)
        if req.field in ("name", "url_tags") and not isinstance(req.value, str):
            return MetaWriteResult(False, E_INVALID, False)
        return None

    def _apply(self, req: MetaWriteRequest, now: datetime) -> MetaWriteResult:
        before = self.objects[req.object_id].get(req.field)
        self.objects[req.object_id][req.field] = req.value
        if req.field in BUDGET_FIELDS:
            self._budget[req.object_id].append(now)
        if req.field == "spend_cap":
            self._spend_cap[req.object_id].append(now)
        self._last_edit[req.object_id] = now
        return MetaWriteResult(True, E_OK, True, before=before, after=req.value)


class FakeClock:
    """Manual clock for tests."""

    def __init__(self, start: datetime) -> None:
        self.now = start

    def __call__(self) -> datetime:
        return self.now

    def advance(self, **delta: float) -> None:
        self.now = self.now + timedelta(**delta)
