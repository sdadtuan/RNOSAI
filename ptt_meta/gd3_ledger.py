"""GĐ3 D12: append-only ledger for experiments, audiences and creative bandit runs, without a migration.

Same storage as the D10 promotion ledger: rows of meta_policies with active = FALSE, scope 'account' (scope_id = ad
account) or 'client' (scope_id = client), and the record under one document key per kind (meta_gd3_experiment /
meta_gd3_audience / meta_gd3_bandit). policy_params reads active rows only and autonomy_promotion / gd3_notify read
document ? 'meta_autonomy', so these rows never reach D5 resolution, the D3 snapshot or the D10 ledger; this module
reads document ? '<its key>' only, so it never sees a D10 row.

Rows are only inserted, never updated or deleted. One pg_advisory_xact_lock per (key, tenant, object) orders the seq
of one object. Every read / write sets the strict C4 tenant context and filters tenant_id in SQL.
"""
from __future__ import annotations

import json
import uuid
from datetime import datetime
from typing import Any, Mapping

EXPERIMENT_KEY = "meta_gd3_experiment"
AUDIENCE_KEY = "meta_gd3_audience"
BANDIT_KEY = "meta_gd3_bandit"
KEYS = (EXPERIMENT_KEY, AUDIENCE_KEY, BANDIT_KEY)
SCOPES = ("account", "client")

# The key is a fixed constant (KEYS), never caller input; it is still passed as a parameter.
RECORDS_SQL = """
SELECT document -> %(key)s, created_at, id::text
FROM meta_policies
WHERE tenant_id = %(tenant_id)s AND active = FALSE AND document ? %(key)s
  AND (%(object_id)s::text IS NULL OR document -> %(key)s ->> 'object_id' = %(object_id)s::text)
ORDER BY created_at, (document -> %(key)s ->> 'seq')::int, id
"""
INSERT_SQL = """
INSERT INTO meta_policies (id, tenant_id, scope, scope_id, version, document, approved_by, active, created_at)
VALUES (%(id)s, %(tenant_id)s, %(scope)s, %(scope_id)s, 0, %(document)s::jsonb, NULL, FALSE, %(created_at)s)
"""
LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended(%(key)s, 0))"


class LedgerError(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


def _memory(unit: Any) -> bool:
    from ptt_meta.change_requests import _InMemoryUnit

    return isinstance(unit, _InMemoryUnit)


def _check_key(key: str) -> None:
    if key not in KEYS:
        raise LedgerError("ledger_key_invalid")


def records(unit: Any, key: str, *, object_id: str | None = None) -> list[dict[str, Any]]:
    """Records of one kind in the unit's tenant (optionally one object), oldest first."""
    from ptt_meta.cr_server_inputs import legacy_rls

    _check_key(key)
    if _memory(unit):
        out = [dict(doc.document[key]) for tenant, doc in unit.store.policies
               if tenant == unit.tenant and not doc.active and key in (doc.document or {})]
    else:
        legacy_rls(unit.cur, unit.tenant)
        unit.cur.execute(RECORDS_SQL, {"tenant_id": unit.tenant, "key": key, "object_id": object_id})
        out = []
        for record, _at, _id in unit.cur.fetchall():
            value = json.loads(record) if isinstance(record, str) else record
            if not isinstance(value, Mapping):
                raise LedgerError("ledger_unreadable")
            out.append(dict(value))
    if object_id is not None:
        out = [r for r in out if r.get("object_id") == object_id]
    return sorted(out, key=lambda r: (str(r.get("object_id")), int(r.get("seq") or 0)))


def append(unit: Any, key: str, *, object_id: str, kind: str, actor_id: str, at: datetime, client_id: str | None,
           scope: str, scope_id: str, data: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Insert one record (never updated). seq counts the records of the object inside the advisory lock."""
    from ptt_meta.cr_server_inputs import legacy_rls
    from ptt_meta.policy_params import PolicyDocument

    _check_key(key)
    if scope not in SCOPES or not str(scope_id or "").strip():
        raise LedgerError("ledger_scope_invalid")
    if not _memory(unit):
        legacy_rls(unit.cur, unit.tenant)
        unit.cur.execute(LOCK_SQL, {"key": f"{key}:{unit.tenant}:{object_id}"})
    seq = len(records(unit, key, object_id=object_id)) + 1
    record = {"id": str(uuid.uuid4()), "seq": seq, "kind": kind, "at": at.isoformat(), "object_id": object_id,
              "client_id": client_id, "actor_id": actor_id, "data": json.loads(json.dumps(dict(data or {}), default=str))}
    if _memory(unit):
        unit.store.policies.append((unit.tenant, PolicyDocument(
            id=record["id"], scope=scope, scope_id=str(scope_id), version=0, document={key: record}, active=False,
            created_at=at)))
        return record
    unit.cur.execute(INSERT_SQL, {
        "id": record["id"], "tenant_id": unit.tenant, "scope": scope, "scope_id": str(scope_id),
        "document": json.dumps({key: record}, ensure_ascii=False, sort_keys=True), "created_at": at,
    })
    return record
