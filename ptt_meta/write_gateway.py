"""GĐ3 D4: write side of MetaGateway behind PTT_META_AGENT_WRITE_GATEWAY_ENABLED (default OFF).

Spec v2.6 FR-9.6..9.10, 4.9.5 (30 seconds per object), 4.9.6, Appendix D (E_QUOTA_EXHAUSTED,
E_EDIT_TOO_SOON, E_RATE_LIMIT, E_BREAKER_OPEN), Appendix E (points per 300 s window).

Design invariants:
- The read path in ptt_meta/gateway.py (read_graph, its _quota counter, classify_graph_error) is
  untouched; this module keeps its own ledger per (tenant_id, ad_account_id) and only reuses the
  read module's constants, quota_limit() and block_seconds().
- Flag OFF: WriteQuotaGate.write/submit/drain and write_via_gateway raise WriteGatewayDisabled and
  send nothing.
- There is no default HTTP transport. A gate needs an injected transport or a MetaWriteMock and
  refuses to be built without one.
- Check order before a send: K0 env -> write flag -> kill switch (when its flag is on) -> breaker
  (when its flag is on) -> 30 s per object -> quota points. Rollback and protective actions are
  not exempt from the 30 s rule, quota or the global kill switch.
- A timeout or 5xx is never retried automatically: Meta may have applied the change, so the
  outcome is returned as unknown for the verify step (D8) to read back.
- Zero LLM paths (AC-29). Persisting meta_api_calls is opt-in and never stores a token.
"""
from __future__ import annotations

import heapq
import itertools
import json
import logging
import math
import uuid
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta
from typing import Any, Callable, Mapping

from ptt_meta.agent_flags import flag_enabled, kill_k0_engaged
from ptt_meta.gateway import (
    EDIT_BLOCK_SECONDS,
    WINDOW_SECONDS,
    ApiCallRecord,
    _persist,
    block_seconds,
    quota_limit,
)
from ptt_meta.meta_write_mock import E_TIMEOUT, MetaWriteMock, MetaWriteRequest, MetaWriteResult
from ptt_meta.workflow_port import Clock, as_utc, utc_now

logger = logging.getLogger(__name__)

FLAG = "PTT_META_AGENT_WRITE_GATEWAY_ENABLED"

WRITE_POINTS = 3
READ_POINTS = 1
# Proposal: the spec gives no retry cap; this mirrors the D2 workflow job default (max_attempts=5).
MAX_ATTEMPTS = 5

E_QUOTA_EXHAUSTED = "E_QUOTA_EXHAUSTED"
E_EDIT_TOO_SOON = "E_EDIT_TOO_SOON"
E_RATE_LIMIT = "E_RATE_LIMIT"
E_AUTH = "E_AUTH"
E_META_VALIDATION = "E_META_VALIDATION"
E_KILL_SWITCH = "E_KILL_SWITCH"
E_BREAKER_OPEN = "E_BREAKER_OPEN"
E_TIMEOUT_CODE = "E_TIMEOUT"
# Proposal: internal code for a Meta 5xx answer (outcome unknown, not retried).
E_META_SERVER = "E_META_SERVER"

PRIORITY_PROTECTIVE = 1  # protective actions and rollback
PRIORITY_HOT = 2  # hot path
PRIORITY_APPROVED = 3  # other approved CRs
PRIORITY_COLD = 4  # cold path, audit
PRIORITY_BACKFILL = 5
PRIORITIES = (PRIORITY_PROTECTIVE, PRIORITY_HOT, PRIORITY_APPROVED, PRIORITY_COLD, PRIORITY_BACKFILL)

STATUS_SENT = "sent"
STATUS_REFUSED = "refused"
STATUS_REQUEUED = "requeued"
STATUS_DEAD_LETTER = "dead_letter"
STATUS_FAILED = "failed"
STATUS_UNKNOWN = "unknown"

_RETRYABLE_PRECHECK = frozenset({E_EDIT_TOO_SOON, E_QUOTA_EXHAUSTED})
_RETRYABLE_META = frozenset({E_RATE_LIMIT, E_EDIT_TOO_SOON})
_UNKNOWN_OUTCOME = frozenset({E_TIMEOUT_CODE, E_META_SERVER})
# Proposal: CB-01/CB-02 count Meta-side failures only; local refusals (E_CONFLICT precondition,
# idempotency conflicts) and rate limits (handled by backoff) are not breaker errors.
_BREAKER_COUNTED = frozenset({E_AUTH, E_META_VALIDATION, E_META_SERVER, E_TIMEOUT_CODE})


class WriteGatewayError(Exception):
    def __init__(self, code: str, message: str | None = None) -> None:
        super().__init__(message or code)
        self.code = code


class WriteGatewayDisabled(WriteGatewayError):
    def __init__(self) -> None:
        super().__init__("write_gateway_disabled", f"{FLAG} is OFF")


def write_gateway_enabled(environ: Mapping[str, str] | None = None) -> bool:
    return flag_enabled(FLAG, environ)


# ---------------------------------------------------------------------------
# Error classification (write side)
# ---------------------------------------------------------------------------


def classify_write_error(
    code: Any,
    subcode: Any = None,
    *,
    status: int | None = None,
    timeout: bool = False,
) -> str | None:
    """Internal code for a Meta write answer, None for success.
    80004, 4, 17 (user) and 32 (page) -> E_RATE_LIMIT; 613 + 4841018 -> E_EDIT_TOO_SOON; 613 without that subcode ->
    E_RATE_LIMIT (proposal); 190/102 -> E_AUTH; timeout -> E_TIMEOUT; HTTP 5xx -> E_META_SERVER
    (proposal); any other error code -> E_META_VALIDATION. Codes must be re-checked against the
    Graph version in use before the pilot."""
    if timeout:
        return E_TIMEOUT_CODE
    c = str(code).strip() if code is not None else ""
    s = str(subcode).strip() if subcode is not None else ""
    if c in {"190", "102"}:
        return E_AUTH
    if c in {"80004", "4", "17", "32"}:
        return E_RATE_LIMIT
    if c == "613":
        return E_EDIT_TOO_SOON if s == "4841018" else E_RATE_LIMIT
    if status is not None and status >= 500:
        return E_META_SERVER
    if c:
        return E_META_VALIDATION
    if status is not None and status >= 400:
        return E_META_VALIDATION
    return None


# ---------------------------------------------------------------------------
# Usage headers (FR-9.7)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class UsageSnapshot:
    util_pct: float | None
    regain_seconds: int | None
    access_tier: str | None
    sources: tuple[str, ...]


def _header(headers: Mapping[str, Any], name: str) -> Any:
    lowered = name.lower()
    for key, value in headers.items():
        if str(key).lower() == lowered:
            return value
    return None


def _json_header(headers: Mapping[str, Any], name: str) -> Any:
    raw = _header(headers, name)
    if raw is None:
        return None
    if isinstance(raw, (dict, list)):
        return raw
    try:
        return json.loads(str(raw))
    except (TypeError, ValueError):
        return None


def _pct(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if math.isnan(number) or number < 0:
        return None
    return number


def parse_usage_headers(headers: Mapping[str, Any] | None) -> UsageSnapshot | None:
    """Defensive parser for X-App-Usage, X-Business-Use-Case-Usage and X-Ad-Account-Usage.
    Field names (call_count, total_cputime, total_time, acc_id_util_pct, reset_time_duration,
    estimated_time_to_regain_access, ads_api_access_tier) follow Meta's public docs and must be
    verified before the pilot. Missing or malformed headers are ignored, never raised."""
    if not isinstance(headers, Mapping) or not headers:
        return None
    pcts: list[float] = []
    regain: list[int] = []
    tier: str | None = None
    sources: list[str] = []

    app = _json_header(headers, "X-App-Usage")
    if isinstance(app, Mapping):
        found = [p for p in (_pct(app.get(k)) for k in ("call_count", "total_cputime", "total_time")) if p is not None]
        if found:
            pcts.extend(found)
            sources.append("x-app-usage")

    account = _json_header(headers, "X-Ad-Account-Usage")
    if isinstance(account, Mapping):
        util = _pct(account.get("acc_id_util_pct"))
        if util is not None:
            pcts.append(util)
            sources.append("x-ad-account-usage")
        reset = _pct(account.get("reset_time_duration"))
        if reset and util is not None and util >= 100:
            regain.append(int(reset))
        if isinstance(account.get("ads_api_access_tier"), str):
            tier = account["ads_api_access_tier"]

    buc = _json_header(headers, "X-Business-Use-Case-Usage")
    if isinstance(buc, Mapping):
        used_buc = False
        for entries in buc.values():
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if not isinstance(entry, Mapping):
                    continue
                found = [
                    p for p in (_pct(entry.get(k)) for k in ("call_count", "total_cputime", "total_time")) if p is not None
                ]
                if found:
                    pcts.extend(found)
                    used_buc = True
                minutes = _pct(entry.get("estimated_time_to_regain_access"))
                if minutes:
                    regain.append(int(minutes * 60))
                    used_buc = True
                if isinstance(entry.get("ads_api_access_tier"), str):
                    tier = tier or entry["ads_api_access_tier"]
        if used_buc:
            sources.append("x-business-use-case-usage")

    if not sources:
        return None
    return UsageSnapshot(
        util_pct=max(pcts) if pcts else None,
        regain_seconds=max(regain) if regain else None,
        access_tier=tier,
        sources=tuple(sources),
    )


# ---------------------------------------------------------------------------
# Ledger, edit stamps, queue
# ---------------------------------------------------------------------------


@dataclass
class QuotaLedger:
    """Points per (tenant_id, ad_account_id) in a sliding 300-second window."""

    window: timedelta = timedelta(seconds=WINDOW_SECONDS)
    entries: dict[tuple[str, str], list[tuple[datetime, int]]] = field(default_factory=dict)
    blocked_until: dict[tuple[str, str], datetime] = field(default_factory=dict)

    def _live(self, key: tuple[str, str], now: datetime) -> list[tuple[datetime, int]]:
        live = [(t, p) for t, p in self.entries.get(key, []) if now - t < self.window]
        self.entries[key] = live
        return live

    def used(self, key: tuple[str, str], now: datetime) -> int:
        return sum(p for _, p in self._live(key, now))

    def check(self, key: tuple[str, str], points: int, limit: int, now: datetime) -> datetime | None:
        """None when `points` fit under `limit`; otherwise the earliest time they would."""
        blocked = self.blocked_until.get(key)
        retry: datetime | None = blocked if blocked is not None and blocked > now else None
        live = self._live(key, now)
        need = sum(p for _, p in live) + points - limit
        if need > 0:
            if points > limit:
                return now + self.window
            freed = 0
            for stamp, pts in sorted(live):
                freed += pts
                if freed >= need:
                    expiry = stamp + self.window
                    retry = expiry if retry is None or expiry > retry else retry
                    break
        return retry

    def spend(self, key: tuple[str, str], points: int, now: datetime) -> None:
        self.entries.setdefault(key, []).append((now, points))

    def block(self, key: tuple[str, str], until: datetime) -> None:
        current = self.blocked_until.get(key)
        if current is None or until > current:
            self.blocked_until[key] = until

    def calibrate(self, key: tuple[str, str], snapshot: UsageSnapshot, limit: int | None, now: datetime) -> None:
        """Raise (never lower) local usage to what Meta reports; honour a regain-access wait."""
        if snapshot.util_pct is not None and limit:
            target = math.ceil(limit * min(snapshot.util_pct, 100.0) / 100.0)
            current = self.used(key, now)
            if target > current:
                self.spend(key, target - current, now)
        if snapshot.regain_seconds:
            self.block(key, now + timedelta(seconds=snapshot.regain_seconds))


@dataclass(frozen=True)
class WriteRequest:
    tenant_id: str
    ad_account_id: str
    object_id: str
    field: str
    value: Any
    meta_call_key: str
    priority: int = PRIORITY_APPROVED
    source: str = "agent"
    action: str | None = None
    is_protective: bool = False
    client_id: str | None = None
    campaign_id: str | None = None
    playbook_code: str | None = None
    expected: Any = None
    check_expected: bool = False
    access_tier: str | None = None
    cr_id: str | None = None


@dataclass(frozen=True)
class WriteOutcome:
    status: str
    ok: bool
    error: str | None = None
    code: Any = None
    subcode: Any = None
    retry_at: datetime | None = None
    attempts: int = 0
    quota_used: int | None = None
    quota_limit: int | None = None
    quota_warn: bool = False
    breakers_opened: tuple[str, ...] = ()
    detail: Mapping[str, Any] = field(default_factory=dict)
    result: Any = None


@dataclass(frozen=True)
class TransportResponse:
    """What an injected transport may return instead of a MetaWriteResult."""

    status: int
    body: Mapping[str, Any]
    headers: Mapping[str, Any] = field(default_factory=dict)


WriteTransport = Callable[[WriteRequest], Any]


@dataclass(order=True)
class _QueueEntry:
    priority: int
    seq: int
    request: WriteRequest = field(compare=False)
    attempts: int = field(default=0, compare=False)
    not_before: datetime | None = field(default=None, compare=False)
    last_error: str | None = field(default=None, compare=False)


def priority_for(*, source: str, is_protective: bool, default: int = PRIORITY_APPROVED) -> int:
    if source == "rollback" or is_protective:
        return PRIORITY_PROTECTIVE
    return default


class WriteQuotaGate:
    """In-memory write gate (durable queue via meta_workflow_jobs is D7, proposal)."""

    def __init__(
        self,
        *,
        transport: WriteTransport | None = None,
        mock: MetaWriteMock | None = None,
        clock: Clock = utc_now,
        environ: Mapping[str, str] | None = None,
        default_access_tier: str | None = None,
        kill_switch_store: Any = None,
        breaker_store: Any = None,
        max_attempts: int = MAX_ATTEMPTS,
        quota_warn_pct: float | None = None,
        hook: Callable[[str, Mapping[str, Any]], None] | None = None,
        persist_calls: bool = False,
        audit_sink: Any = None,
    ) -> None:
        if transport is None and mock is None:
            raise WriteGatewayError("write_transport_required", "inject a transport or a MetaWriteMock")
        self._transport = transport
        self._mock = mock
        self._clock = clock
        self._environ = environ
        self._tier = default_access_tier
        self.kill_switch_store = kill_switch_store
        self.breaker_store = breaker_store
        self.max_attempts = max_attempts
        if quota_warn_pct is None:
            from ptt_meta.circuit_breakers import breaker_params

            quota_warn_pct = breaker_params()["circuit_breaker.quota_warn_pct"]
        self.quota_warn_pct = quota_warn_pct
        self._hook = hook
        self._persist_calls = persist_calls
        self._audit_sink = audit_sink
        self.ledger = QuotaLedger()
        self.edit_stamps: dict[tuple[str, str], datetime] = {}
        self.calls: list[ApiCallRecord] = []
        self.dead_letters: list[tuple[WriteRequest, str]] = []
        self._queue: list[_QueueEntry] = []
        self._seq = itertools.count()

    # -- helpers -------------------------------------------------------------
    @property
    def transport(self) -> WriteTransport | None:
        return self._transport

    def now(self) -> datetime:
        return as_utc("clock", self._clock())

    def _emit(self, event: str, payload: Mapping[str, Any]) -> None:
        if self._hook is not None:
            self._hook(event, payload)

    def _limit(self, tier: str | None) -> int | None:
        return quota_limit(tier or self._tier, dict(self._environ) if self._environ is not None else None)

    def _require_enabled(self) -> None:
        if not write_gateway_enabled(self._environ):
            raise WriteGatewayDisabled()

    @staticmethod
    def _key(tenant_id: str, ad_account_id: str) -> tuple[str, str]:
        return (tenant_id.strip().lower(), ad_account_id.strip())

    # -- read accounting -----------------------------------------------------
    def record_read(self, tenant_id: str, ad_account_id: str, *, points: int = READ_POINTS) -> None:
        """Count a read in this ledger (≈1 point). read_graph keeps its own counter unchanged."""
        self._require_enabled()
        self.ledger.spend(self._key(tenant_id, ad_account_id), points, self.now())

    def observe_headers(self, tenant_id: str, ad_account_id: str, headers: Mapping[str, Any] | None,
                        *, access_tier: str | None = None) -> UsageSnapshot | None:
        snapshot = parse_usage_headers(headers)
        if snapshot is not None:
            tier = access_tier or snapshot.access_tier
            self.ledger.calibrate(self._key(tenant_id, ad_account_id), snapshot, self._limit(tier), self.now())
        return snapshot

    # -- prechecks -----------------------------------------------------------
    def precheck_slot(
        self,
        tenant_id: str,
        ad_account_id: str,
        object_id: str | None,
        *,
        points: int = WRITE_POINTS,
        access_tier: str | None = None,
    ) -> tuple[str | None, datetime | None, int | None, int | None]:
        """(error, retry_at, used, limit) for the 30 s rule and quota, without sending."""
        moment = self.now()
        tenant = tenant_id.strip().lower()
        if object_id:
            last = self.edit_stamps.get((tenant, object_id))
            gap = timedelta(seconds=EDIT_BLOCK_SECONDS)
            if last is not None and moment < last + gap:
                return E_EDIT_TOO_SOON, last + gap, None, None
        key = self._key(tenant_id, ad_account_id)
        limit = self._limit(access_tier)
        used = self.ledger.used(key, moment)
        if limit is None:
            return E_QUOTA_EXHAUSTED, None, used, None
        retry = self.ledger.check(key, points, limit, moment)
        if retry is not None:
            return E_QUOTA_EXHAUSTED, retry, used, limit
        return None, None, used, limit

    def _kill_and_breaker(self, req: WriteRequest) -> WriteOutcome | None:
        from ptt_meta.circuit_breakers import breakers_enabled, evaluate_breakers
        from ptt_meta.kill_switches import evaluate_kill_switches, kill_switch_enabled

        if kill_switch_enabled(self._environ):
            decision = evaluate_kill_switches(
                {
                    "tenant_id": req.tenant_id,
                    "client_id": req.client_id,
                    "ad_account_id": req.ad_account_id,
                    "playbook_code": req.playbook_code,
                    "object_id": req.object_id,
                    "campaign_id": req.campaign_id,
                    "source": req.source,
                },
                store=self.kill_switch_store,
                environ=self._environ,
            )
            if decision.blocked:
                return WriteOutcome(
                    STATUS_REFUSED, False, decision.reason_code or E_KILL_SWITCH,
                    detail={"level": decision.level, "on_hold": True},
                )
        if breakers_enabled(self._environ):
            decision = evaluate_breakers(
                {
                    "tenant_id": req.tenant_id,
                    "ad_account_id": req.ad_account_id,
                    "object_id": req.object_id,
                    "campaign_id": req.campaign_id,
                    "action": req.action,
                    "source": req.source,
                    "is_protective": req.is_protective,
                },
                store=self.breaker_store,
                environ=self._environ,
            )
            if decision.blocked:
                return WriteOutcome(
                    STATUS_REFUSED, False, decision.reason_code or E_BREAKER_OPEN,
                    detail={"breaker_codes": list(decision.breaker_codes), "effect": decision.effect, "on_hold": True},
                )
        return None

    # -- single attempt ------------------------------------------------------
    def write(self, req: WriteRequest, *, attempts: int = 0) -> WriteOutcome:
        """One attempt through every check. Does not requeue; see submit/drain for the queue."""
        if kill_k0_engaged(self._environ):
            return WriteOutcome(STATUS_REFUSED, False, E_KILL_SWITCH, attempts=attempts,
                                detail={"level": "K0", "via": "env"})
        self._require_enabled()
        if not str(req.meta_call_key or "").strip():
            raise WriteGatewayError("meta_call_key_required")
        blocked = self._kill_and_breaker(req)
        if blocked is not None:
            return replace(blocked, attempts=attempts)

        error, retry_at, used, limit = self.precheck_slot(
            req.tenant_id, req.ad_account_id, req.object_id, access_tier=req.access_tier
        )
        if error is not None:
            return WriteOutcome(STATUS_REFUSED, False, error, retry_at=retry_at, attempts=attempts,
                                quota_used=used, quota_limit=limit)
        return self._send(req, attempts=attempts + 1, limit=limit)

    def _send(self, req: WriteRequest, *, attempts: int, limit: int | None) -> WriteOutcome:
        moment = self.now()
        key = self._key(req.tenant_id, req.ad_account_id)
        tenant = req.tenant_id.strip().lower()
        status: int | None = None
        headers: Mapping[str, Any] = {}
        code: Any = None
        subcode: Any = None
        raw: Any = None
        timeout = False
        started = moment
        try:
            if self._mock is not None and self._transport is None:
                raw = self._mock.write(
                    MetaWriteRequest(
                        meta_call_key=req.meta_call_key,
                        ad_account_id=req.ad_account_id,
                        object_id=req.object_id,
                        field=req.field,
                        value=req.value,
                        expected=req.expected,
                        check_expected=req.check_expected,
                    )
                )
            else:
                assert self._transport is not None
                raw = self._transport(req)
        except TimeoutError:
            timeout = True

        passthrough: str | None = None
        if isinstance(raw, MetaWriteResult):
            if raw.error == E_TIMEOUT:
                timeout = True
            elif not raw.ok:
                code, subcode = raw.code, raw.subcode
                if code is None:
                    passthrough = raw.error
        elif isinstance(raw, TransportResponse):
            status, headers = raw.status, raw.headers
            err = raw.body.get("error") if isinstance(raw.body, Mapping) else None
            if isinstance(err, Mapping):
                code, subcode = err.get("code"), err.get("error_subcode")
        elif raw is not None:
            raise WriteGatewayError("transport_result_invalid", type(raw).__name__)

        self.ledger.spend(key, WRITE_POINTS, moment)
        internal = passthrough or classify_write_error(code, subcode, status=status, timeout=timeout)
        ok = internal is None
        if ok or internal in _UNKNOWN_OUTCOME:
            self.edit_stamps[(tenant, req.object_id)] = moment
        if headers:
            self.observe_headers(req.tenant_id, req.ad_account_id, headers, access_tier=req.access_tier)

        tier = req.access_tier or self._tier
        retry_at: datetime | None = None
        if internal == E_RATE_LIMIT:
            retry_at = moment + timedelta(seconds=block_seconds(tier, "rate"))
            self.ledger.block(key, retry_at)
        elif internal == E_EDIT_TOO_SOON:
            retry_at = moment + timedelta(seconds=block_seconds(tier, "edit"))
            self.edit_stamps[(tenant, req.object_id)] = moment

        used = self.ledger.used(key, moment)
        warn = bool(limit) and self.quota_warn_pct is not None and used * 100.0 / limit > self.quota_warn_pct
        if warn:
            logger.warning("meta write quota above warn threshold: %s/%s", used, limit)
            self._emit("quota_warn", {"tenant_id": tenant, "ad_account_id": req.ad_account_id,
                                      "used": used, "limit": limit})

        record = ApiCallRecord(
            request_id=uuid.uuid4().hex,
            ad_account_id=req.ad_account_id,
            endpoint=req.object_id,
            method="POST",
            points_est=WRITE_POINTS,
            error_code=str(code) if code is not None else internal,
            error_subcode=str(subcode) if subcode is not None else None,
            latency_ms=int((self.now() - started).total_seconds() * 1000),
            internal_error=internal,
            backoff_seconds=int((retry_at - moment).total_seconds()) if retry_at else None,
        )
        self.calls.append(record)
        if self._persist_calls:
            _persist(record, tenant)

        opened = self._feed_breakers(req, internal, moment)
        if internal == E_AUTH:
            self._emit("admin_alert", {"tenant_id": tenant, "ad_account_id": req.ad_account_id, "error": E_AUTH})

        if ok:
            final = STATUS_SENT
        elif internal in _UNKNOWN_OUTCOME:
            final = STATUS_UNKNOWN
        else:
            final = STATUS_FAILED
        return WriteOutcome(
            final, ok, internal, code=code, subcode=subcode, retry_at=retry_at, attempts=attempts,
            quota_used=used, quota_limit=limit, quota_warn=warn, breakers_opened=opened, result=raw,
            detail={"verify_required": internal in _UNKNOWN_OUTCOME},
        )

    def _feed_breakers(self, req: WriteRequest, internal: str | None, moment: datetime) -> tuple[str, ...]:
        from ptt_meta.circuit_breakers import breakers_enabled, record_write_outcome

        if not breakers_enabled(self._environ) or self.breaker_store is None:
            return ()
        if internal is not None and internal not in _BREAKER_COUNTED:
            return ()
        result = record_write_outcome(
            self.breaker_store,
            tenant_id=req.tenant_id,
            ad_account_id=req.ad_account_id,
            ok=internal is None,
            error_code=internal,
            server_error=internal in _UNKNOWN_OUTCOME,
            now=moment,
            environ=self._environ,
            audit_sink=self._audit_sink,
        )
        return result.opened

    # -- queue -----------------------------------------------------------------
    def submit(self, req: WriteRequest) -> None:
        self._require_enabled()
        if req.priority not in PRIORITIES:
            raise WriteGatewayError("priority_invalid", f"priority must be one of {PRIORITIES}")
        heapq.heappush(self._queue, _QueueEntry(req.priority, next(self._seq), req))

    def pending(self) -> list[tuple[int, str, int, datetime | None]]:
        return [(e.priority, e.request.meta_call_key, e.attempts, e.not_before) for e in sorted(self._queue)]

    def drain(self, *, max_items: int | None = None) -> list[tuple[WriteRequest, WriteOutcome]]:
        """Process ready items by priority (1 first), FIFO inside a tier. Items refused by the 30 s rule
        or quota, and Meta rate limits, go back with a not_before; after max_attempts sends an item
        is dead-lettered. Timeouts/5xx are returned for verification, never resent."""
        if kill_k0_engaged(self._environ):
            return []
        self._require_enabled()
        done: list[tuple[WriteRequest, WriteOutcome]] = []
        moment = self.now()
        ready = sorted(e for e in self._queue if e.not_before is None or e.not_before <= moment)
        waiting = [e for e in self._queue if not (e.not_before is None or e.not_before <= moment)]
        requeue: list[_QueueEntry] = []
        for entry in ready:
            if max_items is not None and len(done) >= max_items:
                requeue.append(entry)
                continue
            outcome = self.write(entry.request, attempts=entry.attempts)
            retryable = (outcome.status == STATUS_REFUSED and outcome.error in _RETRYABLE_PRECHECK) or (
                outcome.status == STATUS_FAILED and outcome.error in _RETRYABLE_META
            )
            if retryable:
                if outcome.attempts >= self.max_attempts:
                    self.dead_letters.append((entry.request, outcome.error or "unknown"))
                    self._emit("dead_letter", {"meta_call_key": entry.request.meta_call_key,
                                               "error": outcome.error, "attempts": outcome.attempts})
                    outcome = replace(outcome, status=STATUS_DEAD_LETTER)
                else:
                    requeue.append(
                        replace(entry, attempts=outcome.attempts, not_before=outcome.retry_at, last_error=outcome.error)
                    )
                    outcome = replace(outcome, status=STATUS_REQUEUED)
            done.append((entry.request, outcome))
        self._queue = waiting + requeue
        heapq.heapify(self._queue)
        return done


def write_via_gateway(request: WriteRequest, *, gate: WriteQuotaGate) -> WriteOutcome:
    """Single write attempt through `gate` (flag, kill switch, breaker, 30 s, quota, send)."""
    return gate.write(request)
