"""S2-1: dry-run wiring of the internal API (ptt_meta/cr_api.py), only when the runtime stub is on.

Runtime stub on = PTT_META_AGENT_GD3_STUB_RUNTIME_ENABLED=1 and PTT_META_CAMPAIGN_WRITE_STUB=1. Then build_deps gives:

- a WriteQuotaGate on MetaWriteMock (never a transport), so the policy quota step runs precheck_slot instead of
  holding every approved CR for a missing gate. K0, kill switches, breakers and RLS are unchanged. S2-2: with a
  repository the quota ledger is shared through the database (SharedQuotaLedger), so cr_api and the worker see the
  same usage per (tenant, ad account);
- a reader for rollback / undo that reads what the stub writes left in the tenant's database (DbStubReader).

Nothing here calls Meta, a model or the network. S2-3: in real-write mode (campaign_write.real_write_mode) runtime_deps
gives the gate on GraphWriteTransport and GraphReader instead (ptt_meta/real_write_runtime.py).
"""
from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Mapping, Sequence

from ptt_meta.change_requests import ChangeRequestError
from ptt_meta.write_gateway import QuotaLedger

logger = logging.getLogger(__name__)

# precheck_slot needs a tier for its limit; "limited" is the lower Meta quota (gateway.LIMITED_POINTS).
STUB_ACCESS_TIER = "limited"
APPLIED = "applied"
# A failed quota read counts as this many points in the window: the slot is refused, never assumed free.
UNREADABLE_POINTS = 10**9

STUB_STATE_SQL = """
SELECT r.id::text AS cr_id, r.created_at, r.executed_at,
       r.meta_response -> 'execution' ->> 'finished_at' AS finished_at,
       r.meta_response -> 'execution' -> 'items' -> i.object_id AS entry
FROM change_request_items i
JOIN campaign_write_requests r ON r.tenant_id = i.tenant_id AND r.id = i.cr_id
WHERE i.tenant_id = %(tenant_id)s::uuid AND r.tenant_id = %(tenant_id)s::uuid AND i.object_id = %(object_id)s
  AND r.meta_response -> 'execution' -> 'items' -> i.object_id IS NOT NULL
"""
# S2-2 shared quota: stub writes applied on one ad account, stamped with the execution's finished_at (started_at while
# the CR is still executing). meta_api_calls is not used: the application role may only read it (see the report).
STUB_QUOTA_SQL = """
SELECT r.meta_response -> 'execution' ->> 'finished_at' AS finished_at,
       r.meta_response -> 'execution' ->> 'started_at' AS started_at,
       COUNT(*) AS applied
FROM campaign_write_requests r
CROSS JOIN LATERAL jsonb_each(
    CASE WHEN jsonb_typeof(r.meta_response -> 'execution' -> 'items') = 'object'
         THEN r.meta_response -> 'execution' -> 'items' ELSE '{}'::jsonb END) AS e(object_id, entry)
WHERE r.tenant_id = %(tenant_id)s::uuid AND r.external_account_id = %(account)s AND e.entry ->> 'state' = 'applied'
GROUP BY 1, 2
"""


def stub_runtime_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """The new flag (read from `environ`) and the campaign write stub (process environment, as the executor reads it)."""
    from ptt_meta.agent_flags import gd3_stub_runtime_enabled
    from ptt_meta.campaign_write import campaign_write_stub_mode

    return gd3_stub_runtime_enabled(environ) and campaign_write_stub_mode()


def stub_write_gate(environ: Mapping[str, str], *, kill_switch_store: Any, breaker_store: Any, repo: Any = None,
                    clock: Callable[[], datetime] | None = None, persist_calls: bool = True) -> Any:
    """WriteQuotaGate on MetaWriteMock (no transport). With `repo`, its ledger counts the tenant's stub writes in the
    database too (SharedQuotaLedger)."""
    from ptt_meta.meta_write_mock import MetaWriteMock
    from ptt_meta.write_gateway import WriteQuotaGate
    from ptt_meta.workflow_port import utc_now

    tick = clock or utc_now
    gate = WriteQuotaGate(mock=MetaWriteMock(clock=tick), clock=tick, environ=dict(environ),
                          default_access_tier=STUB_ACCESS_TIER, kill_switch_store=kill_switch_store,
                          breaker_store=breaker_store, persist_calls=persist_calls)
    if repo is not None:
        gate.ledger = SharedQuotaLedger(StubQuotaSource(repo))
    return gate


class StubQuotaSource:
    """Points already spent on (tenant, ad account) in the window, from the stub writes stored in the database:
    WRITE_POINTS per applied item. Each read is its own tenant transaction (legacy RLS + tenant filter)."""

    def __init__(self, repo: Any) -> None:
        self.repo = repo

    def __call__(self, key: tuple[str, str], now: datetime, window: timedelta) -> list[tuple[datetime, int]]:
        from ptt_meta.change_requests import _InMemoryUnit
        from ptt_meta.cr_server_inputs import _dict_rows, legacy_rls
        from ptt_meta.write_gateway import WRITE_POINTS

        tenant, account = key
        with self.repo.unit(tenant) as unit:
            if isinstance(unit, _InMemoryUnit):
                rows = []
                for (owner, _), row in unit.store.rows.items():
                    if owner != unit.tenant or str(row.get("external_account_id") or "") != account:
                        continue
                    execution = (row.get("meta_response") or {}).get("execution") or {}
                    items = execution.get("items") if isinstance(execution.get("items"), Mapping) else {}
                    count = sum(1 for entry in items.values() if isinstance(entry, Mapping) and entry.get("state") == APPLIED)
                    if count:
                        rows.append({"finished_at": execution.get("finished_at"),
                                     "started_at": execution.get("started_at"), "applied": count})
            else:
                legacy_rls(unit.cur, unit.tenant)
                unit.cur.execute(STUB_QUOTA_SQL, {"tenant_id": unit.tenant, "account": account})
                rows = _dict_rows(unit.cur)
        spent = []
        for row in rows:
            stamp = _moment(row.get("finished_at")) or _moment(row.get("started_at")) or now
            if now - stamp < window:
                spent.append((stamp, WRITE_POINTS * int(row["applied"])))
        return spent


class SharedQuotaLedger(QuotaLedger):
    """QuotaLedger whose usage is the larger of this process's own entries and the database's (StubQuotaSource).

    The larger, not the sum: a write this process made is in both (gate.write spends it, the executor then records
    the item applied), so a sum would count it twice and two gates would see different levels. A failed read counts
    as an exhausted window (fail closed)."""

    def __init__(self, source: Callable[[tuple[str, str], datetime, timedelta], list[tuple[datetime, int]]]) -> None:
        super().__init__()
        self._source = source

    def _live(self, key: tuple[str, str], now: datetime) -> list[tuple[datetime, int]]:
        own = super()._live(key, now)
        try:
            shared = self._source(key, now, self.window)
        except Exception as exc:
            logger.warning("shared quota read failed: %s", exc.__class__.__name__)
            return [*own, (now, UNREADABLE_POINTS)]
        return shared if sum(p for _, p in shared) > sum(p for _, p in own) else own


def _moment(value: Any) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str) and value.strip():
        try:
            parsed = datetime.fromisoformat(value.strip())
        except ValueError:
            return None
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    return None


_EARLIEST = datetime.min.replace(tzinfo=timezone.utc)


def current_value(rows: Sequence[Mapping[str, Any]], field: str) -> tuple[bool, Any]:
    """(exists, value) from execution entries of the CRs that touched one object.

    The value of the latest applied stub write (by finished_at, then executed_at), else the `expected` of the earliest
    CR (created_at) that recorded one, else (False, None)."""
    entries = [(row, row["entry"]) for row in rows
                if isinstance(row.get("entry"), Mapping) and row["entry"].get("field") == field]
    applied = [(row, entry) for row, entry in entries if entry.get("state") == APPLIED]
    if applied:
        def done(pair: tuple[Mapping[str, Any], Mapping[str, Any]]) -> tuple[datetime, str]:
            row = pair[0]
            return (_moment(row.get("finished_at")) or _moment(row.get("executed_at")) or _EARLIEST,
                    str(row.get("cr_id") or ""))

        return True, max(applied, key=done)[1].get("value")
    recorded = [(row, entry) for row, entry in entries if entry.get("expected") is not None]
    if recorded:
        def created(pair: tuple[Mapping[str, Any], Mapping[str, Any]]) -> tuple[datetime, str]:
            return _moment(pair[0].get("created_at")) or _EARLIEST, str(pair[0].get("cr_id") or "")

        return True, min(recorded, key=created)[1].get("expected")
    return False, None


class TenantStubReader:
    """cr_verify.Reader for one tenant. Each read is its own tenant transaction (read_back and check_validity call the
    reader outside any unit). A database error propagates: read_back turns it into a failed read (fail closed)."""

    def __init__(self, repo: Any, tenant_id: str) -> None:
        self.repo = repo
        self.tenant = tenant_id

    def read(self, object_id: str, field: str) -> tuple[bool, Any]:
        from ptt_meta.change_requests import _InMemoryUnit
        from ptt_meta.cr_server_inputs import _dict_rows, legacy_rls

        with self.repo.unit(self.tenant) as unit:
            if isinstance(unit, _InMemoryUnit):
                rows = []
                for item in unit.store.items:
                    if item["tenant_id"] != unit.tenant or str(item["object_id"]) != object_id:
                        continue
                    row = unit.store.rows.get((unit.tenant, item["cr_id"])) or {}
                    execution = (row.get("meta_response") or {}).get("execution") or {}
                    entry = (execution.get("items") or {}).get(object_id)
                    if entry is not None:
                        rows.append({"cr_id": item["cr_id"], "created_at": row.get("created_at"),
                                     "executed_at": row.get("executed_at"),
                                     "finished_at": execution.get("finished_at"), "entry": entry})
            else:
                legacy_rls(unit.cur, unit.tenant)
                unit.cur.execute(STUB_STATE_SQL, {"tenant_id": unit.tenant, "object_id": object_id})
                rows = _dict_rows(unit.cur)
        return current_value(rows, field)


class DbStubReader:
    """Holds the repository; cr_api binds it to the caller's tenant per request (for_tenant). Unbound reads refuse."""

    def __init__(self, repo: Any) -> None:
        self.repo = repo

    def for_tenant(self, tenant_id: str) -> TenantStubReader:
        return TenantStubReader(self.repo, tenant_id)

    def read(self, object_id: str, field: str) -> tuple[bool, Any]:
        raise ChangeRequestError("reader_tenant_required", "bind the reader to a tenant first (for_tenant)")


RUNTIME_STUB = "stub"
RUNTIME_REAL = "real"
RUNTIME_OFF = "off"


def runtime_mode(environ: Mapping[str, str] | None = None) -> str:
    """stub (S2-1 runtime stub), real (S2-3 campaign_write.real_write_mode) or off. With both the runtime stub flag and
    the real-write flag on there is never a real transport: the stub when it is fully on, else off (logged)."""
    from ptt_meta.agent_flags import gd3_real_write_enabled, gd3_stub_runtime_enabled
    from ptt_meta.campaign_write import real_write_mode

    if gd3_stub_runtime_enabled(environ) and gd3_real_write_enabled(environ):
        logger.warning("runtime flags conflict: stub runtime and real write both on, no real transport")
        return RUNTIME_STUB if stub_runtime_enabled(environ) else RUNTIME_OFF
    if stub_runtime_enabled(environ):
        return RUNTIME_STUB
    if real_write_mode(environ):
        return RUNTIME_REAL
    return RUNTIME_OFF


def runtime_deps(environ: Mapping[str, str], *, repo: Any, kill_store: Any,
                 breaker_store: Any) -> dict[str, Any]:
    """write_gate and reader for build_deps: both None unless the runtime stub or real-write mode is on."""
    mode = runtime_mode(environ)
    if mode == RUNTIME_STUB:
        return {"write_gate": stub_write_gate(environ, kill_switch_store=kill_store, breaker_store=breaker_store,
                                              repo=repo),
                "reader": DbStubReader(repo)}
    if mode == RUNTIME_REAL:
        from ptt_meta.graph_reader import GraphReader
        from ptt_meta.real_write_runtime import real_write_gate

        return {"write_gate": real_write_gate(environ, kill_switch_store=kill_store, breaker_store=breaker_store,
                                              repo=repo),
                "reader": GraphReader(repo, environ=dict(environ))}
    return {"write_gate": None, "reader": None}
