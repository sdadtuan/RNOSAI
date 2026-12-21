"""S2-1: dry-run wiring of the internal API (ptt_meta/cr_api.py), only when the runtime stub is on.

Runtime stub on = PTT_META_AGENT_GD3_STUB_RUNTIME_ENABLED=1 and PTT_META_CAMPAIGN_WRITE_STUB=1. Then build_deps gives:

- a WriteQuotaGate on MetaWriteMock (never a transport), so the policy quota step runs precheck_slot instead of
  holding every approved CR for a missing gate. K0, kill switches, breakers and RLS are unchanged. The quota ledger is
  the gate's own memory (one per cr_api process) until S2-2;
- a reader for rollback / undo that reads what the stub writes left in the tenant's database (DbStubReader).

Nothing here calls Meta, a model or the network.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Mapping, Sequence

from ptt_meta.change_requests import ChangeRequestError

# precheck_slot needs a tier for its limit; "limited" is the lower Meta quota (gateway.LIMITED_POINTS).
STUB_ACCESS_TIER = "limited"
APPLIED = "applied"

STUB_STATE_SQL = """
SELECT r.id::text AS cr_id, r.created_at, r.executed_at,
       r.meta_response -> 'execution' ->> 'finished_at' AS finished_at,
       r.meta_response -> 'execution' -> 'items' -> i.object_id AS entry
FROM change_request_items i
JOIN campaign_write_requests r ON r.tenant_id = i.tenant_id AND r.id = i.cr_id
WHERE i.tenant_id = %(tenant_id)s::uuid AND r.tenant_id = %(tenant_id)s::uuid AND i.object_id = %(object_id)s
  AND r.meta_response -> 'execution' -> 'items' -> i.object_id IS NOT NULL
"""


def stub_runtime_enabled(environ: Mapping[str, str] | None = None) -> bool:
    """The new flag (read from `environ`) and the campaign write stub (process environment, as the executor reads it)."""
    from ptt_meta.agent_flags import gd3_stub_runtime_enabled
    from ptt_meta.campaign_write import campaign_write_stub_mode

    return gd3_stub_runtime_enabled(environ) and campaign_write_stub_mode()


def stub_write_gate(environ: Mapping[str, str], *, kill_switch_store: Any, breaker_store: Any) -> Any:
    from ptt_meta.meta_write_mock import MetaWriteMock
    from ptt_meta.write_gateway import WriteQuotaGate
    from ptt_meta.workflow_port import utc_now

    return WriteQuotaGate(mock=MetaWriteMock(clock=utc_now), environ=dict(environ),
                          default_access_tier=STUB_ACCESS_TIER, kill_switch_store=kill_switch_store,
                          breaker_store=breaker_store, persist_calls=True)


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


def runtime_deps(environ: Mapping[str, str], *, repo: Any, kill_store: Any,
                 breaker_store: Any) -> dict[str, Any]:
    """write_gate and reader for build_deps: both None unless the runtime stub is on."""
    if not stub_runtime_enabled(environ):
        return {"write_gate": None, "reader": None}
    return {"write_gate": stub_write_gate(environ, kill_switch_store=kill_store, breaker_store=breaker_store),
            "reader": DbStubReader(repo)}
